/**
 * What the browser gets for a run. The stored `steps` (SQL text, log queries,
 * tool output previews) and the raw error stay in the database as the audit
 * trail and never leave the backend: admins see the final answer and, while it
 * works, a step count for a generic "working…" indicator.
 */
export const RUN_COLUMNS =
  'id, conversation_id, question, status, steps, answer, error, actor_label, created_at, finished_at, expense_draft, expense_draft_status, expense_id';

export function toPublicRun(row: Record<string, unknown>): Record<string, unknown> {
  const { steps, error, answer, ...rest } = row;
  return {
    ...rest,
    step_count: Array.isArray(steps) ? steps.length : 0,
    answer: typeof answer === 'string' ? scrubAnswer(answer) : null,
    error: error ? 'The assistant could not finish this answer. Please try again or ask a narrower question.' : null,
  };
}

/** Backstop for the prompt's "never show SQL": drops SQL code blocks from the answer. */
export function scrubAnswer(answer: string): string {
  return answer.replace(/```\s*(sql|postgres|postgresql|psql|plpgsql)\b[\s\S]*?```/gi, '_(query details omitted)_');
}
