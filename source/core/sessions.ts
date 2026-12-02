type SessionClaim = {
	supersede: () => void;
};

type SessionSlot = {
	release: () => void;
};

const activeSessions = new Map<string, SessionClaim>();

/**
Claims the only slot for `session`. Claiming a slot supersedes the request that held it, and the claim remains valid across retries of the same request.
*/
export const claimSession = (session: string, supersede: () => void): SessionSlot => {
	const claim: SessionClaim = {supersede};
	const previousClaim = activeSessions.get(session);

	// Publish the new claim first, so releasing the previous request cannot clear the slot that replaced it.
	activeSessions.set(session, claim);
	previousClaim?.supersede();

	return {
		release() {
			if (activeSessions.get(session) === claim) {
				activeSessions.delete(session);
			}
		},
	};
};
