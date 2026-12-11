import type { UserRow } from './db.js';

// Stripe subscription states during which an account can't be deleted: it is, or may still be, paid
// for. A subscription cancelled "at period end" stays "active" until that day; when it ends, Stripe
// sends customer.subscription.deleted and the webhook stores "canceled".
const RUNNING_SUBSCRIPTION = new Set(['active', 'trialing', 'past_due', 'unpaid', 'incomplete', 'paused']);

export interface DeletionDecision {
  allowed: boolean;
  code?: 'ADMIN' | 'SUBSCRIPTION_RUNNING';
  reason?: string;
  // When a running subscription's current period ends (RFC 3339), if known.
  until?: string | null;
}

// Whether an account may delete itself now.
export function accountDeletion(user: UserRow | null): DeletionDecision {
  if (user?.is_admin === 1) {
    return { allowed: false, code: 'ADMIN', reason: "Admin accounts can't be deleted from the portal." };
  }
  if (user && RUNNING_SUBSCRIPTION.has(user.subscription_status)) {
    const until = user.current_period_end;
    const when = until ? ` (the current period ends on ${until.slice(0, 10)})` : '';
    return {
      allowed: false,
      code: 'SUBSCRIPTION_RUNNING',
      until,
      reason:
        `Your subscription is still running${when}. Cancel it with Manage subscription: ` +
        'you can delete your account once it has ended.',
    };
  }
  return { allowed: true };
}
