type PublicOpportunityCandidate = {
  status?: string | null;
  verificationStatus?: string | null;
  eligibilityStatus?: string | null;
  openingDate?: Date | null;
  deadline?: Date | null;
  applicationUrl?: string | null;
};

function isValidApplicationRoute(
  value: string | null | undefined,
): boolean {
  const route = value?.trim();
  if (!route) return false;

  if (/^mailto:/i.test(route)) {
    const address = route.slice(7).split("?")[0];
    return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(address);
  }

  try {
    const url = new URL(route);
    return (
      url.protocol === "https:" &&
      Boolean(url.hostname) &&
      !url.username &&
      !url.password
    );
  } catch {
    return false;
  }
}

export function getPublicOpportunityAccessError(
  opportunity: PublicOpportunityCandidate,
  now: Date = new Date(),
): string | null {
  if (opportunity.status !== "PUBLISHED") {
    return "This opportunity is not published.";
  }

  if (opportunity.verificationStatus !== "VERIFIED") {
    return "This opportunity has not been officially verified.";
  }

  if (opportunity.eligibilityStatus !== "VERIFIED_ELIGIBLE") {
    return "This opportunity has not been verified as eligible for applicants.";
  }

  if (opportunity.openingDate && opportunity.openingDate > now) {
    return "Applications for this opportunity have not opened yet.";
  }

  if (opportunity.deadline && opportunity.deadline < now) {
    return "The application deadline for this opportunity has passed.";
  }

  if (!isValidApplicationRoute(opportunity.applicationUrl)) {
    return "This opportunity does not have a valid official application route.";
  }

  return null;
}
