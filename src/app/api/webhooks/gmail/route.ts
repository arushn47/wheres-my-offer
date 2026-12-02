import { NextRequest, NextResponse } from 'next/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { runSync } from '@/lib/sync/engine';
import { drainPersonalPush } from '@/lib/sync/personal-push';
import { runSharedCollegeSync } from '@/lib/sync/canonical/shared-college-sync';
import { OAuth2Client } from 'google-auth-library';
import { randomUUID } from 'node:crypto';
import { describeError, diagnosticForStorage, diagnosticMessage } from '@/lib/error-diagnostics';

export const maxDuration = 300;

interface PubSubPayload {
  message?: {
    data?: string;
    messageId?: string;
    publishTime?: string;
  };
  subscription?: string;
}

interface GmailPushData {
  emailAddress?: string;
  historyId?: string;
}

/**
 * POST /api/webhooks/gmail
 *
 * Webhook receiver for Google Cloud Pub/Sub push notifications.
 * Automatically triggers incremental sync when a new email arrives in Gmail.
 */
export async function POST(req: NextRequest) {
  try {
    const authorization = req.headers.get('authorization');
    const token = authorization?.startsWith('Bearer ')
      ? authorization.slice('Bearer '.length)
      : null;
    const audience = process.env.GOOGLE_PUBSUB_AUDIENCE;
    const expectedServiceAccount = process.env.GOOGLE_PUBSUB_SERVICE_ACCOUNT;
    if (!token || !audience || !expectedServiceAccount) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const authClient = new OAuth2Client();
    const ticket = await authClient.verifyIdToken({
      idToken: token,
      audience,
    });
    const payload = ticket.getPayload();
    if (
      payload?.iss !== 'https://accounts.google.com' &&
      payload?.iss !== 'accounts.google.com'
    ) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    if (payload.email !== expectedServiceAccount) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body: PubSubPayload = await req.json();

    if (!body.message?.data) {
      return NextResponse.json({ message: 'No data in Pub/Sub payload' }, { status: 200 });
    }

    // Decode base64 Pub/Sub payload
    const decodedStr = Buffer.from(body.message.data, 'base64').toString('utf-8');
    let pushData: GmailPushData;

    try {
      pushData = JSON.parse(decodedStr);
    } catch {
      console.warn('Malformed Pub/Sub message data:', decodedStr);
      return NextResponse.json({ message: 'Invalid payload format' }, { status: 200 });
    }

    const { emailAddress, historyId } = pushData;

    if (!emailAddress) {
      return NextResponse.json({ message: 'Missing emailAddress' }, { status: 200 });
    }

    const messageId = body.message.messageId;
    const subscription = body.subscription;
    if (!messageId || !subscription) {
      return NextResponse.json({ error: 'Missing Pub/Sub message identity' }, { status: 400 });
    }

    const supabase = createAdminClient();

    // Completed messages must not reacquire an expired processing lease on redelivery.
    const { data: previous, error: previousError } = await supabase.from('gmail_pubsub_inbox')
      .select('status').eq('subscription', subscription).eq('message_id', messageId).maybeSingle();
    if (previousError) return NextResponse.json({ error: 'Webhook inbox is unavailable' }, { status: 503 });
    if (previous?.status === 'completed') return NextResponse.json({ success: true, duplicate: true }, { status: 200 });

    const runId = randomUUID();
    const { data: claimed, error: claimError } = await supabase.rpc('claim_gmail_pubsub_message', {
      p_subscription: subscription,
      p_message_id: messageId,
      p_email_address: emailAddress,
      p_history_id: historyId || null,
      p_publish_time: body.message.publishTime || null,
      p_run_id: runId,
      p_lease_seconds: 300,
    });
    if (claimError) {
      console.error('[Pub/Sub] Idempotency claim failed:', describeError(claimError));
      return NextResponse.json({ error: 'Webhook idempotency is unavailable' }, { status: 503 });
    }
    if (claimed !== true) {
      return NextResponse.json({ message: 'Push is still processing; retry' }, { status: 503 });
    }

    // Find the user who owns this Gmail account
    const { data: account, error } = await supabase
      .from('gmail_accounts')
      .select('id, user_id, account_type, email, access_token_encrypted, refresh_token_encrypted, token_expiry, last_sync_at, last_history_id')
      .eq('email', emailAddress)
      .eq('is_connected', true)
      .maybeSingle();

    if (error) {
      await supabase.rpc('fail_gmail_pubsub_message', {
        p_subscription: subscription,
        p_message_id: messageId,
        p_run_id: runId,
        p_error: diagnosticForStorage({ operation: 'find_connected_account', error: describeError(error) }),
      });
      return NextResponse.json({ error: 'Connected account lookup unavailable' }, { status: 503 });
    }
    if (!account) {
      console.warn(`[Pub/Sub] No connected account found for email ${emailAddress} — acknowledging terminal state`);
      await supabase.rpc('complete_gmail_pubsub_message', {
        p_subscription: subscription,
        p_message_id: messageId,
        p_run_id: runId,
      });
      return NextResponse.json({ message: 'Account not found (acknowledged)' }, { status: 200 });
    }

    // Both inboxes wait for their durable checkpoint before acknowledging.
    const sharedCollegeInbox = (process.env.SHARED_COLLEGE_EMAIL || 'arush.23bce10472@vitbhopal.ac.in').toLowerCase();
    const isSharedCollegeSource =
      account.account_type === 'college' &&
      emailAddress.toLowerCase() === sharedCollegeInbox;

    // Non-designated student college inboxes do not trigger shared ingests.
    // Acknowledge immediately to avoid spinning background jobs or retries.
    if (account.account_type === 'college' && !isSharedCollegeSource) {
      await supabase.rpc('complete_gmail_pubsub_message', {
        p_subscription: subscription,
        p_message_id: messageId,
        p_run_id: runId,
      });
      return NextResponse.json({
        success: true,
        message: `Ignored non-primary College inbox ${emailAddress}`,
      }, { status: 200 });
    }

    console.log(`[Pub/Sub] Triggering ${isSharedCollegeSource ? 'shared College ingest' : 'Personal sync'} for ${emailAddress} at historyId ${historyId}`);
    const processPush = async () => {
      let operation = isSharedCollegeSource ? 'shared_college_sync' : 'personal_sync';
      try {
        if (isSharedCollegeSource) {
          let result: Awaited<ReturnType<typeof runSharedCollegeSync>>;
          let runs = 0;
          const globalDeadline = Date.now() + 45_000;
          do {
            result = await runSharedCollegeSync({ limit: 100, globalDeadline });
            runs++;
            if (result.alreadyRunning || result.userWorkPending || result.failed > 0 || !result.hasMore) break;
          } while (runs < 3 && Date.now() < globalDeadline - 5000);
          if (result.alreadyRunning || result.failed > 0 || result.hasMore) throw new Error('Shared College sync has saved work remaining; retry this push');
          const { data: checkpoint, error: checkpointError } = await supabase.from('gmail_accounts')
            .select('last_history_id').eq('id', account.id).maybeSingle();
          if (checkpointError) throw checkpointError;
          const cursor = checkpoint?.last_history_id || '';
          if (historyId && (!/^\d+$/.test(cursor) || !/^\d+$/.test(historyId) || BigInt(cursor) < BigInt(historyId))) {
            throw new Error('Shared College history checkpoint is behind this push; retry');
          }
          console.log(`[Shared College Ingest] ${emailAddress}:`, { runs, ...result });
        } else if (account.account_type === 'personal') {
          await drainPersonalPush({
            admin: supabase, sync: runSync, userId: account.user_id,
            accountId: account.id, historyId,
          });
        }
        operation = 'complete_gmail_pubsub_message';
        const { data: completed, error: completeError } = await supabase.rpc('complete_gmail_pubsub_message', {
          p_subscription: subscription,
          p_message_id: messageId,
          p_run_id: runId,
        });
        if (completeError) throw completeError;
        if (completed !== true) throw new Error('Push completion lease was lost');
        return true;
      } catch (syncErr) {
        const diagnostic = describeError(syncErr);
        const errorMsg = diagnosticMessage(diagnostic);
        const context = { operation, messageId, runId, error: diagnostic };
        console.error(`[Pub/Sub] Background sync failed for ${emailAddress}:`, errorMsg, context);

        // Terminal setup or credential errors must NOT cause infinite Pub/Sub retries.
        const isTerminalError =
          errorMsg.includes('Complete setup to sync') ||
          errorMsg.includes('No connected') ||
          errorMsg.includes('invalid_grant') ||
          errorMsg.includes('Token has been expired or revoked') ||
          errorMsg.includes('Token expired and refresh failed') ||
          errorMsg.includes('User was not found');

        // Diagnostics must also survive a failure to record/acknowledge the error.
        // Keep the existing terminal policy and never reject the after() callback.
        try {
          if (isTerminalError) {
            console.warn(`[Pub/Sub] Marking terminal failure as completed in inbox to prevent retry storm: ${errorMsg}`);
            const { error: recordError } = await supabase.rpc('complete_gmail_pubsub_message', {
              p_subscription: subscription,
              p_message_id: messageId,
              p_run_id: runId,
            });
            if (recordError) throw recordError;
          } else {
            const { error: recordError } = await supabase.rpc('fail_gmail_pubsub_message', {
              p_subscription: subscription,
              p_message_id: messageId,
              p_run_id: runId,
              p_error: diagnosticForStorage({ operation, messageId, runId, error: diagnostic }),
            });
            if (recordError) throw recordError;
          }
        } catch (recordError) {
          console.error('[Pub/Sub] Failed to record background outcome:', {
            operation: isTerminalError ? 'complete_gmail_pubsub_message' : 'fail_gmail_pubsub_message',
            messageId, runId, originalError: diagnostic, error: describeError(recordError),
          });
        }
        return isTerminalError;
      }
    };

    // Busy, failed or unfinished work receives a Pub/Sub retry for either inbox.
    const completed = await processPush();
    return NextResponse.json({ success: completed, message: completed ? `${isSharedCollegeSource ? 'Shared College' : 'Personal'} sync complete` : 'Sync checkpoint saved; retry' }, { status: completed ? 200 : 503 });

  } catch (err) {
    console.error('Error handling Gmail Pub/Sub webhook:', describeError(err));
    return NextResponse.json({ error: 'Internal handler error' }, { status: 500 });
  }
}
