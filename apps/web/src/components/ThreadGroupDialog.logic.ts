/**
 * Whether a rename or ungroup must wait for archived members. A failed load with no snapshot
 * has no rows and is not loading, so the error must block too or archived members go stale.
 */
export function isArchivedMembersPending(archived: {
  readonly isLoading: boolean;
  readonly error: string | null;
}): boolean {
  return archived.isLoading || archived.error !== null;
}
