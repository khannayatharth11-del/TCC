import { createHash, randomUUID } from "node:crypto";
import {
  organizationContentCreateSchema,
  organizationContentUpdateSchema,
  organizationEvidenceReviewSchema,
  organizationEvidenceSubmissionSchema,
  organizationEventCreateSchema,
  organizationEventUpdateSchema,
  organizationInvitationCreateSchema,
  organizationProfileUpdateSchema,
} from "@shared/schema";

export function eventInput(title = `Synthetic event ${randomUUID()}`) {
  return organizationEventCreateSchema.parse({
    title,
    description: "Synthetic defensive engineering event for a PostgreSQL integration test.",
    type: "conference",
    location: "Test City",
    startDate: "2027-03-01T09:00:00.000Z",
    endDate: "2027-03-01T17:00:00.000Z",
  });
}

export function contentInput(title = `Synthetic content ${randomUUID()}`) {
  return organizationContentCreateSchema.parse({
    title,
    description: "Synthetic content for testing organization ownership and moderation.",
    type: "article",
    category: "security",
    content:
      "Defensive engineering notes for a synthetic integration fixture. " +
      "The fixture exercises organization ownership, moderation, publication, " +
      "isolation and rollback behavior without relying on external services.",
  });
}

export function evidenceInput(
  expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
) {
  return organizationEvidenceSubmissionSchema.parse({
    evidenceType: "business_registration",
    issuer: "Synthetic Registry",
    referenceCode: `TEST-${randomUUID()}`,
    referenceUrl: "https://registry.example.test/records/synthetic",
    expiresAt,
  });
}

export function tokenHash(): string {
  return createHash("sha256").update(randomUUID()).digest("hex");
}

export function invitationStorageInput(
  email: string,
  expiresAt: Date,
  role: "member" | "recruiter" = "member",
) {
  const parsed = organizationInvitationCreateSchema.parse({ email, role });
  return {
    email: parsed.email,
    role: parsed.role,
    tokenHash: tokenHash(),
    expiresAt,
  };
}

export function invitationTokenInput(expiresAt: Date) {
  return {
    tokenHash: tokenHash(),
    expiresAt,
  };
}

export function evidenceReviewInput(
  status: "verified" | "rejected" | "expired" | "under_review" | "more_information_requested",
  reviewNotes?: string,
) {
  return organizationEvidenceReviewSchema.parse({
    status,
    ...(reviewNotes !== undefined ? { reviewNotes } : {}),
  });
}

export function organizationProfileUpdateInput(description: string) {
  return organizationProfileUpdateSchema.parse({ description });
}

export function organizationProfileCityInput(headquartersCity: string) {
  return organizationProfileUpdateSchema.parse({ headquartersCity });
}

export function partialEventUpdateInput(title: string) {
  return organizationEventUpdateSchema.parse({ title });
}

export function partialContentUpdateInput(title: string) {
  return organizationContentUpdateSchema.parse({ title });
}
