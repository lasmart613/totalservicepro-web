/** Browser helper: ask the server to send the org welcome email. Never throws. */
export async function postOrgWelcome(
  accessToken: string,
  organizationId: number | string
): Promise<void> {
  try {
    await fetch('/api/org/welcome', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ organizationId }),
    });
  } catch {
    // Welcome email is best-effort and must not break org setup.
  }
}
