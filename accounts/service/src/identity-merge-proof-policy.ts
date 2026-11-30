import type { TakosumiSubject } from "@takosjp/takosumi-accounts-contract";
import type { AccountsStore } from "./store-contract.ts";
import type { AccountEmailProofRecord, IdentityMergeOperation, IdentityOperationReceiptRecord } from "./identity-state.ts";
import { normalizeMergeEmail } from "./identity-state.ts";

export const freshnessMs = 5 * 60_000;

export class IdentityMergeConflict extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

export async function eligibleEvidence(
  store: AccountsStore,
  source: TakosumiSubject,
  target: TakosumiSubject,
  now: number,
): Promise<readonly [AccountEmailProofRecord, AccountEmailProofRecord]> {
  if (!store.findAccountEmailProof || !store.findAccountsByEmailCandidate)
    throw new IdentityMergeConflict("merge_unavailable");
  const results = await Promise.all(
    [source, target].map(async (subject) => {
      const [account, proof] = await Promise.all([
        store.findAccount(subject),
        store.findAccountEmailProof!(subject),
      ]);
      if (
        !account ||
        account.emailVerified !== true ||
        !proof ||
        account.email !== proof.address ||
        proof.subject !== subject ||
        proof.observedAt > now ||
        now - proof.observedAt > freshnessMs ||
        proof.validUntil <= now ||
        normalizeMergeEmail(proof.address) !== proof.normalizedAddress ||
        (proof.authoritative !== true && proof.verification !== "mailbox")
      )
        throw new IdentityMergeConflict("merge_conflict");
      const binding = await store.findUpstreamIdentity(proof);
      const status = await store.findUpstreamIdentityStatus?.(proof);
      if (binding?.subject !== subject || status?.disabledAt !== undefined)
        throw new IdentityMergeConflict("merge_conflict");
      return proof;
    }),
  );
  const [a, b] = results as [AccountEmailProofRecord, AccountEmailProofRecord];
  if (a.normalizedAddress !== b.normalizedAddress)
    throw new IdentityMergeConflict("merge_conflict");
  const candidates = await store.findAccountsByEmailCandidate(
    a.normalizedAddress,
  );
  if (
    candidates.length !== 2 ||
    candidates.some(
      (c) =>
        ![source, target].includes(c.subject) ||
        normalizeMergeEmail(c.email ?? "") !== a.normalizedAddress,
    )
  )
    throw new IdentityMergeConflict("merge_conflict");
  return [a, b];
}

export async function consumedProofReceipts(
  store: AccountsStore,
  op: IdentityMergeOperation,
  now: number,
  generationOffset: number,
): Promise<readonly IdentityOperationReceiptRecord[]> {
  if (!op.sourceProof || !op.targetProof || !store.findIdentityOperationReceipt)
    throw new IdentityMergeConflict("merge_conflict");
  const receipts = await Promise.all(
    [op.sourceProof, op.targetProof].map((p) =>
      store.findIdentityOperationReceipt!(p.receiptId),
    ),
  );
  if (op.sourceProof.receiptId === op.targetProof.receiptId)
    throw new IdentityMergeConflict("merge_conflict");
  const out: IdentityOperationReceiptRecord[] = [];
  for (const [index, receipt] of receipts.entries()) {
    const proof = index === 0 ? op.sourceProof : op.targetProof;
    if (
      !receipt ||
      receipt.role !== (index === 0 ? "source" : "target") ||
      proof.subject !== receipt.subject ||
      proof.identityGeneration !== receipt.identityGeneration ||
      proof.provedAt !== receipt.completedAt ||
      proof.method !== receipt.method ||
      (proof.providerId !== undefined &&
        proof.providerId !== receipt.providerId)
    )
      throw new IdentityMergeConflict("merge_conflict");
    await validateOperationReceipt(
      store,
      op,
      receipt,
      now,
      true,
      generationOffset,
    );
    out.push(receipt);
  }
  return out;
}
export async function validateOperationReceipt(
  store: AccountsStore,
  op: IdentityMergeOperation,
  r: IdentityOperationReceiptRecord,
  now: number,
  consumed: boolean,
  offset: number,
): Promise<void> {
  const subject = r.role === "source" ? op.sourceSubject : op.targetSubject;
  if (
    !Number.isSafeInteger(r.startedAt) ||
    !Number.isSafeInteger(r.completedAt) ||
    !Number.isSafeInteger(r.expiresAt) ||
    !Number.isSafeInteger(r.legConsentAt) ||
    !Number.isSafeInteger(r.identityGeneration) ||
    !["source", "target"].includes(r.role) ||
    r.operationId !== op.operationId ||
    r.sourceSubject !== op.sourceSubject ||
    r.targetSubject !== op.targetSubject ||
    r.subject !== subject ||
    r.browserBindingHash !== op.browserBindingHash ||
    r.policyVersion !== op.policyVersion ||
    r.emailDigest !== op.addressDigest ||
    r.legConsent !== true ||
    r.legConsentAt < r.startedAt ||
    r.legConsentAt > r.completedAt ||
    r.startedAt < op.createdAt ||
    r.completedAt < r.startedAt ||
    r.completedAt > now ||
    r.expiresAt <= now ||
    r.expiresAt > r.startedAt + freshnessMs ||
    !r.transactionDigest ||
    !r.issuerSessionHash.startsWith("sha256:") ||
    !["upstream-oauth-operation", "issuer-credential-reauth"].includes(
      r.method,
    ) ||
    (consumed
      ? r.consumedByOperation !== op.operationId
      : r.consumedByOperation !== undefined) ||
    r.identityGeneration + offset !==
      (await store.getAccountAuthenticationGeneration?.(subject)) ||
    !store.isHostedOidcSessionHashRevoked ||
    (await store.isHostedOidcSessionHashRevoked(r.issuerSessionHash))
  )
    throw new IdentityMergeConflict("merge_conflict");
  const binding = await store.findUpstreamIdentity(r);
  const canonical = await store.findCanonicalAccount?.(
    binding?.subject ?? subject,
  );
  const status = await store.findUpstreamIdentityStatus?.(r);
  if (
    binding?.subject !== subject ||
    canonical?.subject !== subject ||
    status?.disabledAt !== undefined
  )
    throw new IdentityMergeConflict("merge_conflict");
}
