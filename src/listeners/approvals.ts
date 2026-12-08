/**
 * sportsclaw — approval buttons for Discord and Telegram (#98)
 *
 * A gated tool call (write_file, execute_command, a needsApproval tool) waits
 * inside the running engine while the listener shows Allow once / Allow always
 * / Deny buttons. The run continues with exactly the arguments shown, so there
 * is no re-run that could call the tool differently.
 *
 * Only users in the listener's ALLOWED_USERS list can answer. With no list,
 * nobody can approve and the gate denies, as it did before this existed. An
 * unanswered request is denied after APPROVAL_TIMEOUT_MS. Pending requests live
 * in memory: a restart drops them, and their runs end with it.
 */

import { randomBytes } from "node:crypto";
import type { ApprovalDecision } from "../approval.js";

/** How long a request waits for an answer before it is denied. */
export const APPROVAL_TIMEOUT_MS = 5 * 60_000;

const CHOICES: Record<string, ApprovalDecision> = { o: "allow-once", a: "allow-always", d: "deny" };
const CODES: Record<ApprovalDecision, string> = { "allow-once": "o", "allow-always": "a", deny: "d" };

/** The buttons, in display order. */
export const APPROVAL_BUTTONS: ReadonlyArray<{ decision: ApprovalDecision; label: string }> = [
  { decision: "allow-once", label: "Allow once" },
  { decision: "allow-always", label: "Allow always" },
  { decision: "deny", label: "Deny" },
];

/** Button id / callback data: sc_apr_<id>_<o|a|d>. */
export function approvalButtonId(id: string, decision: ApprovalDecision): string {
  return `sc_apr_${id}_${CODES[decision]}`;
}

export function parseApprovalButton(data: string): { id: string; decision: ApprovalDecision } | null {
  const match = /^sc_apr_([a-f0-9]{8})_([oad])$/.exec(data);
  return match ? { id: match[1], decision: CHOICES[match[2]] } : null;
}

/** How a request ended: an approver's answer, or a timeout / cancel (no approver). */
export interface ApprovalOutcome {
  decision: ApprovalDecision;
  approver?: string;
}

interface Pending {
  approvers: ReadonlySet<string>;
  settle: (outcome: ApprovalOutcome) => void;
}

/** In-memory registry of requests waiting for an answer. */
export class PendingApprovals {
  private readonly pending = new Map<string, Pending>();

  constructor(private readonly timeoutMs = APPROVAL_TIMEOUT_MS) {}

  /**
   * Open a request that only `approvers` can answer. Returns null when there
   * are no approvers: the caller should deny without showing anything.
   */
  open(approvers: ReadonlySet<string> | null): { id: string; outcome: Promise<ApprovalOutcome> } | null {
    if (!approvers || approvers.size === 0) return null;
    let id = randomBytes(4).toString("hex");
    while (this.pending.has(id)) id = randomBytes(4).toString("hex");
    const outcome = new Promise<ApprovalOutcome>((resolve) => {
      const timer = setTimeout(() => settle({ decision: "deny" }), this.timeoutMs);
      const settle = (result: ApprovalOutcome) => {
        clearTimeout(timer);
        this.pending.delete(id);
        resolve(result);
      };
      this.pending.set(id, { approvers, settle });
    });
    return { id, outcome };
  }

  /** Record a button press. Only a listed approver's answer settles the request. */
  answer(id: string, userId: string, decision: ApprovalDecision): "resolved" | "unknown" | "forbidden" {
    const entry = this.pending.get(id);
    if (!entry) return "unknown";
    if (!entry.approvers.has(userId)) return "forbidden";
    entry.settle({ decision, approver: userId });
    return "resolved";
  }

  /** Deny a request without an answer (e.g. the prompt could not be sent). */
  cancel(id: string): void {
    this.pending.get(id)?.settle({ decision: "deny" });
  }

  get size(): number {
    return this.pending.size;
  }
}

/**
 * The approval message as plain text, or null when the description is too long
 * to show in full within `maxChars`: an approver must see everything that runs,
 * so an oversized request is denied rather than shown cut short.
 */
export function formatApprovalPrompt(
  action: string,
  description: string,
  maxChars: number,
  opts: { codeBlock?: boolean } = {},
): string | null {
  const minutes = Math.round(APPROVAL_TIMEOUT_MS / 60_000);
  // A code block keeps Discord markdown in the command from changing how it reads.
  const body = opts.codeBlock ? "```\n" + description.replace(/```/g, "`​``") + "\n```" : description;
  const text =
    `Approval required: ${action}\n\n${body}\n\n` +
    `Only allowed users can answer. Denied automatically after ${minutes} minutes.`;
  return text.length <= maxChars ? text : null;
}

/** One line for the prompt message once the request has ended. */
export function describeOutcome(action: string, outcome: ApprovalOutcome): string {
  if (!outcome.approver) return `Approval for ${action} expired or was cancelled: denied.`;
  const verb =
    outcome.decision === "allow-once" ? "allowed once" : outcome.decision === "allow-always" ? "allowed always" : "denied";
  return `${action} ${verb} by ${outcome.approver}.`;
}
