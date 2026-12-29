import { CanceledWorkspaceError, LoginRequiredError } from './chat.ts';

// Only explicit, live chat observations qualify. Never infer deletion from logs or error text.
export function profileDeletion(error: unknown) {
  if (error instanceof LoginRequiredError) {
    return { reason: 'logged-out', description: 'signed-out browser profile', afterSubmission: 'Signed out after submission.' };
  }
  if (error instanceof CanceledWorkspaceError) {
    return {
      reason: 'canceled-workspace', description: 'browser profile with a canceled workspace',
      afterSubmission: 'Workspace cancellation detected after submission.',
    };
  }
}
