import { db } from "@/lib/db";
import type { OpportunityType, Prisma } from "@prisma/client";
import type { OpportunityFilterInput } from "@/lib/validators/opportunity";
import { getPublicOpportunityAccessError } from "@/lib/opportunities/public-access";

export async function listOpportunities(filters: OpportunityFilterInput) {
  const now = new Date();
  const where: Prisma.OpportunityWhereInput = {
    status: "PUBLISHED",
    verificationStatus: "VERIFIED",
    eligibilityStatus: "VERIFIED_ELIGIBLE",
    AND: [
      {
        OR: [
          { deadline: null },
          { deadline: { gte: now } },
        ],
      },
      {
        OR: [
          { openingDate: null },
          { openingDate: { lte: now } },
        ],
      },
    ],
  };

  if (filters.q) {
    where.OR = [
      { title: { contains: filters.q, mode: "insensitive" } },
      { funder: { contains: filters.q, mode: "insensitive" } },
      { description: { contains: filters.q, mode: "insensitive" } },
      { keywords: { has: filters.q.toLowerCase() } },
    ];
  }
  if (filters.country) {
    where.OR = [
      ...(where.OR ?? []),
      { country: { equals: filters.country, mode: "insensitive" } },
      { eligibleCountries: { has: filters.country } },
    ];
  }
  if (filters.sector) where.sector = { contains: filters.sector, mode: "insensitive" };
  if (filters.type) where.type = filters.type as OpportunityType;
  if (filters.fundingType) where.fundingType = { contains: filters.fundingType, mode: "insensitive" };
  if (filters.businessStage) where.businessStages = { has: filters.businessStage as never };
  if (filters.closingSoon) {
    const in14Days = new Date();
    in14Days.setDate(in14Days.getDate() + 14);
    where.deadline = { gte: new Date(), lte: in14Days };
  }

  const orderBy: Prisma.OpportunityOrderByWithRelationInput =
    filters.sort === "deadline"
      ? { deadline: "asc" }
      : filters.sort === "amount"
        ? { maxFunding: "desc" }
        : filters.sort === "recent"
          ? { createdAt: "desc" }
          : { createdAt: "desc" };

  const opportunities = await db.opportunity.findMany({
    where,
    orderBy,
    take: 50,
  });

  return opportunities.filter(
    (opportunity) => !getPublicOpportunityAccessError(opportunity, now),
  );
}

export async function getOpportunityById(id: string) {
  const opportunity = await db.opportunity.findUnique({
    where: { id },
    include: { questions: { orderBy: { order: "asc" } } },
  });

  if (!opportunity) return null;

  const now = new Date();

  // Expire overdue records, but never return them as open opportunities.
  if (
    opportunity.deadline &&
    opportunity.deadline < now &&
    opportunity.verificationStatus !== "EXPIRED"
  ) {
    await db.opportunity.update({
      where: { id },
      data: { verificationStatus: "EXPIRED" },
    });
    return null;
  }

  if (getPublicOpportunityAccessError(opportunity, now)) {
    return null;
  }

  return opportunity;
}

export async function expireOverdueOpportunities() {
  return db.opportunity.updateMany({
    where: { deadline: { lt: new Date() }, verificationStatus: { not: "EXPIRED" } },
    data: { verificationStatus: "EXPIRED" },
  });
}
