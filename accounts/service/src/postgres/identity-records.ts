import { connectionOAuthAttemptBucket, connectionOAuthAttemptPurpose, connectionOAuthAttemptSweepKey, connectionOAuthAttemptSweepLimit, connectionOAuthAttemptSweepCheckpoint, type ConnectionOAuthAttemptSweepInput, type ConnectionOAuthAttemptSweepResult } from "../connection-oauth-attempt.ts";
import type * as FS from "../identity-state.ts";
import type { FinancialSourceAtomicMutation } from "../hosted-identity-records.ts";
import { FinancialSourceDocumentRecords, financialSourceBuckets, financialSourceScopeKey, financialSourceJson, financialSourceEqual, validFinancialSourceAuthority } from "../hosted-identity-records.ts";
import { financialSourceRef } from "../financial-source-contract.ts";
import { readReviewedRecoveryIssuerAvailabilityCheckpoint, consumeReviewedRecoveryIssuerAvailabilityCheckpoint } from "../reviewed-recovery-issuer-availability.ts";
import type { ReviewedRecoveryApprovalMutation } from "../reviewed-recovery-state.ts";
import { canonicalOwnerJson, ownerContextBucket, ownerReceiptBucket, reviewedApprovalBucket, reviewedApprovalCurrentBucket, reviewedApprovalRefBucket, reviewedApprovalRefKey } from "../owner-operation-evidence.ts";
import type {
  CredentialUnlinkIntent,
  CredentialUnlinkReceipt,
  CredentialUnlinkMutation,
} from "../identity-unlink-state.ts";
import type { IdentityMergeRetryCheckpointMutation } from "../identity-state.ts";
import type { IdentityRecordRepository } from "../hosted-identity-records.ts";
import {
  assertMergeMutation,
  identityMergeProofAudit,
  assertCredentialUnlinkMutation,
  unlinkImmutableContext,
  credentialUnlinkAudit,
  identityRecordsEqual,
} from "../hosted-identity-records.ts";
import type {
  IdentityOperationReceiptRecord,
  IdentityMergeMutation,
  UnlinkUpstreamIdentityInput,
} from "../identity-state.ts";
import {
  MERGE_EMAIL_TRIM_CODE_POINTS,
  upstreamIdentityKey,
} from "../identity-state.ts";
import type {
  TakosumiAccountRecord,
  UpstreamIdentityRecord,
} from "../account-identity-records.ts";
import {
  accountFromRow,
  upstreamIdentityFromRow,
  type UpstreamIdentityRow,
  type AccountRow,
  hashSecret,
  type PostgresQueryClient,
  runQuery,
} from "./internal.ts";
import { hashSessionId } from "../session-hash-salt.ts";

const table = "accounts_v1.hosted_identity_records";
function candidatePredicate(address: string, local: string): string {
  const email = `btrim(email,${MERGE_EMAIL_TRIM_CODE_POINTS.map((c) => `chr(${c})`).join("||")})`;
  return `(lower(${email})=lower(${address}) OR (lower(split_part(${email},'@',1))=lower(${local}) AND (octet_length(split_part(${email},'@',2))<>length(split_part(${email},'@',2)) OR strpos(split_part(${email},'@',2),'%')>0 OR strpos(split_part(${email},'@',2),chr(92))>0)))`;
}
const fields = new Set([
  "issuerSessionId",
  "clientId",
  "subject",
  "sourceSubject",
  "targetSubject",
  "authorizationCodeHash",
  "sid",
]);

export class PostgresIdentityRecordRepository
  implements IdentityRecordRepository
{
  constructor(readonly client: PostgresQueryClient) {}
  private financialRecords(): FinancialSourceDocumentRecords {
    return new FinancialSourceDocumentRecords(this, (input) => this.commitFinancialSourceDocuments(input));
  }
  registerFinancialSourceRegistration(value: Parameters<IdentityRecordRepository["registerFinancialSourceRegistration"]>[0]) { return this.financialRecords().registerFinancialSourceRegistration(value); }
  findFinancialSourceRegistration(value: string) { return this.financialRecords().findFinancialSourceRegistration(value); }
  findFinancialSourceParent(value: FS.FinancialSourceParentScope) { return this.financialRecords().findFinancialSourceParent(value); }
  enrollFinancialSourceParents(value: FS.FinancialSourceEnrollmentMutation) { return this.financialRecords().enrollFinancialSourceParents(value); }
  issueFinancialSourceProof(value: FS.FinancialSourceProofMutation) { return this.financialRecords().issueFinancialSourceProof(value); }
  findFinancialSourceProof(value: string) { return this.financialRecords().findFinancialSourceProof(value); }
  async findFinancialSourceProofsForOriginalRequest(input: FS.FinancialSourceProofLookup): Promise<readonly FS.FinancialSourceProofRecord[]> {
    const captured=structuredClone(input);
    return (await runQuery<{document:FS.FinancialSourceProofRecord}>(this.client,`SELECT document FROM ${table} WHERE bucket=$1 AND document->'challenge'->>'registrationRef'=$2 AND document->'challenge'->>'challengeRef'=$3 AND document->>'accessTokenHash'=$4 LIMIT 2`,
      [financialSourceBuckets.proofs,captured.registrationRef,captured.challengeRef,captured.accessTokenHash])).rows.map(row=>structuredClone(row.document));
  }
  findFinancialSourceRaw(value: string) { return this.financialRecords().findFinancialSourceRaw(value); }
  listFinancialSourcePending(value: Parameters<IdentityRecordRepository["listFinancialSourcePending"]>[0]) { return this.financialRecords().listFinancialSourcePending(value); }
  findFinancialSourceMaterialization(value: string) { return this.financialRecords().findFinancialSourceMaterialization(value); }
  commitFinancialSourceMaterialization(value: FS.FinancialSourceMaterializationMutation) { return this.financialRecords().commitFinancialSourceMaterialization(value); }
  findFinancialSourceReceipt(value: Parameters<IdentityRecordRepository["findFinancialSourceReceipt"]>[0]) { return this.financialRecords().findFinancialSourceReceipt(value); }
  recordFinancialSourceReceipt(value: FS.FinancialSourceReceiptMutation) { return this.financialRecords().recordFinancialSourceReceipt(value); }

  /** Common preparation has consumed the opaque checkpoint and supplied fresh
   * now. No hash, read, pool transaction or other await precedes this dispatch.
   * Parent claims serialize against revocation, including an initially absent
   * scope. A lost CAS anywhere aborts every write in this one pooled statement. */
  private async commitFinancialSourceDocuments(input: FinancialSourceAtomicMutation): Promise<boolean> {
    const rows = new Map<string, { bucket: string; key: string; present: boolean; expected: unknown }>();
    for (const check of [...input.checks, ...input.writes]) {
      const key = financialSourceJson([check.bucket, check.key]), old = rows.get(key);
      if (old && (old.present !== (check.record !== undefined) || !financialSourceEqual(old.expected, check.record ?? null))) return false;
      rows.set(key, { bucket: check.bucket, key: check.key, present: check.record !== undefined, expected: check.record ?? null });
    }
    if (new Set(input.writes.map((w) => financialSourceJson([w.bucket,w.key]))).size !== input.writes.length || input.writes.length === 0) return false;
    if (input.authority && !validFinancialSourceAuthority(input.authority, input.now)) return false;
    const writes = input.writes.map((w) => ({ bucket:w.bucket, key:w.key, present:w.record !== undefined, expected:w.record ?? null,
      deleting:w.next === undefined, next:w.next ?? null, subject:w.subject ?? null }));
    const args: unknown[] = [financialSourceJson([...rows.values()]), financialSourceJson(writes)];
    const bind = (value: unknown) => { args.push(value); return `$${args.length}`; };
    const definitions = `expectations AS(SELECT * FROM jsonb_to_recordset($1::jsonb) AS e(bucket text,key text,present boolean,expected jsonb)), write_set AS(SELECT * FROM jsonb_to_recordset($2::jsonb) AS w(bucket text,key text,present boolean,expected jsonb,deleting boolean,next jsonb,subject text))`;
    const proofGuard = input.proofLookup ? `NOT EXISTS(SELECT 1 FROM ${table} p WHERE p.bucket=${bind(financialSourceBuckets.proofs)} AND p.document->'challenge'->>'registrationRef'=${bind(input.proofLookup.registrationRef)} AND p.document->'challenge'->>'challengeRef'=${bind(input.proofLookup.challengeRef)} AND p.document->>'accessTokenHash'=${bind(input.proofLookup.accessTokenHash)})` : "true";
    const claims = `document_claim AS MATERIALIZED(SELECT d.bucket,d.key FROM ${table} d JOIN expectations e ON e.bucket=d.bucket AND e.key=d.key WHERE e.present AND d.document=e.expected ORDER BY d.bucket,d.key FOR UPDATE OF d), base_guard AS MATERIALIZED(SELECT (${proofGuard} AND (SELECT count(*) FROM document_claim)=(SELECT count(*) FROM expectations WHERE present) AND NOT EXISTS(SELECT 1 FROM expectations e JOIN ${table} d ON d.bucket=e.bucket AND d.key=e.key WHERE NOT e.present)) AS valid)`;
    const upsert = (name: string, predicate: string, guard: string) => `${name} AS(INSERT INTO ${table} AS dst(bucket,key,document,subject,other_subject) SELECT w.bucket,w.key,w.next,w.subject,NULL FROM write_set w WHERE NOT w.deleting AND ${predicate} AND ${guard} ORDER BY w.bucket,w.key ON CONFLICT(bucket,key) DO UPDATE SET document=excluded.document,subject=excluded.subject,other_subject=excluded.other_subject WHERE EXISTS(SELECT 1 FROM write_set w WHERE w.bucket=dst.bucket AND w.key=dst.key AND w.present AND dst.document=w.expected) RETURNING bucket,key)`;
    const parentCount = `(SELECT count(*) FROM write_set WHERE bucket='${financialSourceBuckets.parents}' AND NOT deleting)`;
    const parents = upsert("parent_write",`w.bucket='${financialSourceBuckets.parents}'`,"(SELECT valid FROM base_guard)");
    const parentGuard = `(SELECT count(*) FROM parent_write)=${parentCount}`;
    let authority = `authority_claim AS MATERIALIZED(SELECT 1 AS valid WHERE ${parentGuard})`;
    if (input.authority) {
      const a=input.authority,g=a.expectedGrant;
      const token=financialTokenProjection("a");
      authority=`authority_claim AS MATERIALIZED(SELECT a.token_hash FROM accounts_v1.oauth_access_tokens a JOIN ${table} g ON g.bucket='hosted_oidc_grants' AND g.key=${bind(g.sid)} JOIN accounts_v1.accounts account ON account.subject=${bind(g.subject)} WHERE ${parentGuard} AND a.token_hash=${bind(a.accessTokenHash)} AND ${token}=${bind(financialSourceJson(a.expectedAccess))}::jsonb AND a.interface_resolved_revision IS NULL AND a.expires_at>to_timestamp(${bind(input.now)}::double precision/1000.0) AND g.document=${bind(financialSourceJson(g))}::jsonb AND NOT(g.document ? 'revokedAt') AND (g.document->>'absoluteExpiresAt')::bigint>${bind(input.now)} AND COALESCE((SELECT (epoch.document->>'generation')::bigint FROM ${table} epoch WHERE epoch.bucket='authentication_generations' AND epoch.key=${bind(g.subject)}),0)=${bind(a.expectedIdentityGeneration)} AND NOT EXISTS(SELECT 1 FROM ${table} c WHERE c.bucket='canonical_accounts' AND c.key=${bind(g.subject)}) AND NOT EXISTS(SELECT 1 FROM ${table} f WHERE f.bucket='identity_merge_locks' AND f.key=${bind(g.subject)} AND NOT EXISTS(SELECT 1 FROM ${table} operation WHERE operation.bucket='identity_merge_operations' AND operation.key=f.document->>'operationId' AND operation.document->>'status'='active')) AND NOT EXISTS(SELECT 1 FROM ${table} r WHERE (r.bucket='hosted_oidc_revoked_sessions' AND r.key=${bind(g.issuerSessionId)}) OR (r.bucket='hosted_oidc_revoked_clients' AND r.key=${bind(g.clientId)})) FOR UPDATE OF a,g,account)`;
    }
    const guard=`(SELECT valid FROM base_guard) AND ${parentGuard} AND (SELECT count(*) FROM authority_claim)=1`;
    const others=upsert("other_write",`w.bucket<>'${financialSourceBuckets.parents}'`,guard);
    const deleted=`deleted AS(DELETE FROM ${table} d USING write_set w WHERE w.deleting AND w.present AND d.bucket=w.bucket AND d.key=w.key AND d.document=w.expected AND ${guard} RETURNING d.bucket,d.key)`;
    // Runtime cardinality, not a constant 1/0: PostgreSQL must execute every
    // write before deciding whether to abort the whole statement.
    const query=`WITH ${definitions},${claims},${parents},${authority},${others},${deleted} SELECT CASE WHEN NOT(SELECT valid FROM base_guard) THEN 0 ELSE 1/CASE WHEN ${guard} AND (SELECT count(*) FROM parent_write)+(SELECT count(*) FROM other_write)+(SELECT count(*) FROM deleted)=(SELECT count(*) FROM write_set) THEN 1 ELSE 0 END END AS committed`;
    try { return (await runQuery<{committed:number}>(this.client,query,args)).rows[0]?.committed===1; }
    catch(error) { if(isFinancialConflict(error))return false; throw error; }
  }

  async revokeHostedOidcScope(input: FS.FinancialSourceRevocationMutation): Promise<boolean> {
    const scope=input.scope;
    if(!scope || !["grant","issuer-session","client"].includes(scope.kind) || !Number.isSafeInteger(input.now) || input.now<0 || !financialSourceRef(input.evidenceRef))throw new TypeError("invalid_financial_revocation");
    financialSourceScopeKey(scope);
    const field=scope.kind==="grant"?"sid":scope.kind==="issuer-session"?"issuerSessionId":"clientId";
    const value=scope.kind==="grant"?scope.sid:scope.kind==="issuer-session"?scope.issuerSessionId:scope.clientId;
    const cause:FS.FinancialSourceRawCause=scope.kind==="grant"?{kind:"grant-revoked",sid:value,revokedAt:input.now}:scope.kind==="issuer-session"?{kind:"issuer-session-revoked",issuerSessionId:value,revokedAt:input.now}:{kind:"client-revoked",clientId:value,revokedAt:input.now};
    const args:unknown[]=[];const bind=(v:unknown)=>{args.push(v);return `$${args.length}`;};
    const ctes:string[]=[];
    appendFinancialCloseCtes(ctes,"scope_close",`SELECT ${bind(financialSourceJson(scope))}::jsonb AS scope,${bind(financialSourceScopeKey(scope))}::text AS key,${bind(financialSourceJson(cause))}::jsonb AS cause,${bind(input.evidenceRef)}::text AS evidence,${bind(input.now)}::bigint AS now,${bind(crypto.randomUUID())}::text AS attempt,NULL::text AS subject`);
    const dependency=`(SELECT valid FROM scope_close_checked)=1`;
    if(scope.kind!=="grant")ctes.push(`tombstone AS(INSERT INTO ${table}(bucket,key,document) SELECT ${bind(scope.kind==="issuer-session"?"hosted_oidc_revoked_sessions":"hosted_oidc_revoked_clients")},${bind(value)},${bind(financialSourceJson({[field]:value,revokedAt:input.now}))}::jsonb WHERE ${dependency} ON CONFLICT DO NOTHING RETURNING key)`);
    ctes.push(`grants AS(UPDATE ${table} SET document=jsonb_set(document,'{revokedAt}',to_jsonb(${bind(input.now)}::bigint)) WHERE bucket='hosted_oidc_grants' AND document->>'${field}'=${bind(value)} AND NOT(document ? 'revokedAt') AND ${dependency} RETURNING key)`);
    await runQuery(this.client,`WITH ${ctes.join(",")} SELECT valid AS revoked FROM scope_close_checked`,args);
    return true;
  }
  async commitReviewedRecoveryApproval(input: ReviewedRecoveryApprovalMutation): Promise<boolean> {
    const {record:r,pointer:p}=input,a=r.approval,args:unknown[]=[];const bind=(v:unknown)=>{args.push(v);return `$${args.length}`;};
    const opId=bind(a.operationId),source=bind(a.sourceAccountId),target=bind(a.targetAccountId);
    const ref={operationId:a.operationId,recoveryId:a.recoveryId,reviewedApprovalRef:a.reviewedApprovalRef,approvalDigest:r.approvalDigest};
    const opGuard=`bucket='identity_merge_operations' AND key=${opId} AND (document->>'revision')::bigint=${bind(a.operationRevision)} AND document->>'sourceSubject'=${source} AND document->>'targetSubject'=${target} AND document->'contextPlan'->>'planDigest'=${bind(a.planDigest)} AND document ? 'consentAt' AND document->>'status' ${a.mode==="abort-before-active"?"IN ('proved','reconciled','quarantined')":"='quarantined'"}`;
    const generations=`((key=${source} AND (document->>'generation')::bigint=${bind(a.sourceIdentityGeneration)}) OR (key=${target} AND (document->>'generation')::bigint=${bind(a.targetIdentityGeneration)}))`;
    let guard=`(SELECT count(*) FROM operation_claim)=1 AND (SELECT count(*) FROM generation_claim)=2 AND (SELECT count(*) FROM lock_claim)=2`;
    for(const [subject,canonical]of [[a.sourceAccountId,a.mode==="abort-before-active"?a.sourceAccountId:a.targetAccountId],[a.targetAccountId,a.targetAccountId]]as const)guard+=` AND COALESCE((SELECT c.document->>'targetSubject' FROM ${table} c WHERE c.bucket='canonical_accounts' AND c.key=${bind(subject)}),${bind(subject)})=${bind(canonical)}`;
    const hash=bind(r.approvalDigest),record=bind(canonicalOwnerJson(r)),refBody=bind(canonicalOwnerJson(ref));
    guard+=` AND NOT EXISTS(SELECT 1 FROM ${table} h WHERE h.bucket='${reviewedApprovalBucket}' AND h.key=${hash} AND h.document<>${record}::jsonb)`;
    const refKey=bind(reviewedApprovalRefKey(a));
    guard+=` AND NOT EXISTS(SELECT 1 FROM ${table} f WHERE f.bucket='${reviewedApprovalRefBucket}' AND f.key=${refKey} AND f.document<>${refBody}::jsonb)`;
    if(input.expectedApprovalDigest!==undefined)guard+=` AND EXISTS(SELECT 1 FROM ${table} h WHERE h.bucket='${reviewedApprovalBucket}' AND h.key=${bind(input.expectedApprovalDigest)} AND h.document->>'decisionDigest'=${bind(r.decisionDigest)} AND (h.document->'approval'->>'createdAt')::bigint<${bind(a.createdAt)})`;
    const pointer=bind(canonicalOwnerJson(p));
    const newRecordGuard=`${guard} AND NOT EXISTS(SELECT 1 FROM ${table} h WHERE h.bucket='${reviewedApprovalBucket}' AND h.key=${hash}) AND NOT EXISTS(SELECT 1 FROM ${table} f WHERE f.bucket='${reviewedApprovalRefBucket}' AND f.key=${refKey})`;
    const changed=input.expectedApprovalDigest===undefined
      ?`INSERT INTO ${table}(bucket,key,document,subject,other_subject) SELECT '${reviewedApprovalCurrentBucket}',${opId},${pointer}::jsonb,${target},${source} WHERE ${newRecordGuard} ON CONFLICT DO NOTHING RETURNING key`
      :`UPDATE ${table} SET document=${pointer}::jsonb WHERE bucket='${reviewedApprovalCurrentBucket}' AND key=${opId} AND document->>'approvalDigest'=${bind(input.expectedApprovalDigest)} AND (document->>'revision')::bigint=${bind(p.revision-1)} AND document->>'operationId'=${opId} AND ${newRecordGuard} RETURNING key`;
    const replay=`SELECT p.key FROM ${table} p WHERE p.bucket='${reviewedApprovalCurrentBucket}' AND p.key=${opId} AND p.document->>'approvalDigest'=${hash} AND (p.document->>'revision')::bigint=${bind(p.revision)} AND p.document->>'operationId'=${opId} AND EXISTS(SELECT 1 FROM ${table} h WHERE h.bucket='${reviewedApprovalBucket}' AND h.key=${hash} AND h.document=${record}::jsonb) AND EXISTS(SELECT 1 FROM ${table} f WHERE f.bucket='${reviewedApprovalRefBucket}' AND f.key=${refKey} AND f.document=${refBody}::jsonb) AND ${guard} AND NOT EXISTS(SELECT 1 FROM changed)`;
    // One statement on any pooled client; explicit row claims serialize the
    // pending operation, epochs and owned fences before changing approval.
    const sql=`WITH operation_claim AS(SELECT key FROM ${table} WHERE ${opGuard} FOR UPDATE), generation_claim AS(SELECT key FROM ${table} WHERE bucket='authentication_generations' AND ${generations} AND EXISTS(SELECT 1 FROM operation_claim) FOR UPDATE), lock_claim AS(SELECT key FROM ${table} WHERE bucket='identity_merge_locks' AND key IN(${source},${target}) AND document->>'operationId'=${opId} AND EXISTS(SELECT 1 FROM generation_claim) FOR UPDATE), changed AS(${changed}), history AS(INSERT INTO ${table}(bucket,key,document,subject,other_subject) SELECT '${reviewedApprovalBucket}',${hash},${bind(canonicalOwnerJson(r))}::jsonb,${target},${source} FROM changed ON CONFLICT DO NOTHING RETURNING key), refs AS(INSERT INTO ${table}(bucket,key,document,subject,other_subject) SELECT '${reviewedApprovalRefBucket}',${refKey},${bind(canonicalOwnerJson(ref))}::jsonb,${target},${source} FROM changed ON CONFLICT DO NOTHING RETURNING key) SELECT key FROM changed UNION ALL ${replay}`;
    const result=await runQuery(this.client,sql,args);
    return result.rows.length===1;
  }

  async pruneConnectionOAuthAttempts(input: ConnectionOAuthAttemptSweepInput): Promise<ConnectionOAuthAttemptSweepResult> {
    const limit = connectionOAuthAttemptSweepLimit(input);
    const previous = connectionOAuthAttemptSweepCheckpoint(await this.get("maintenance_cursors", connectionOAuthAttemptSweepKey));
    const page = await runQuery<{ key: string }>(this.client, `SELECT key FROM ${table} WHERE bucket=$1 AND key>$2 ORDER BY key LIMIT $3`, [connectionOAuthAttemptBucket, previous.after, limit]);
    if (page.rows.length > limit || page.rows.some(r => typeof r.key !== "string")) throw new Error("invalid Connection OAuth attempt sweep page");
    const keys = page.rows.map(r => r.key);
    const next = JSON.stringify({ generation: previous.generation + 1, after: keys.length < limit ? "" : keys.at(-1)! });
    const result = await runQuery<{ deleted: number; checkpoint_advanced: number }>(this.client, `
      WITH removed AS (
        DELETE FROM ${table} WHERE bucket='${connectionOAuthAttemptBucket}' AND key=ANY($1::text[])
          AND document->>'purpose'='${connectionOAuthAttemptPurpose}'
          AND CASE WHEN jsonb_typeof(document->'expiresAt')='number' THEN
            (document->>'expiresAt')::numeric>=0 AND (document->>'expiresAt')::numeric<=$2::bigint
            AND mod((document->>'expiresAt')::numeric,1)=0 ELSE false END RETURNING key
      ), advanced AS (
        INSERT INTO ${table}(bucket,key,document)
          SELECT 'maintenance_cursors','${connectionOAuthAttemptSweepKey}',$3::jsonb
          WHERE $4='0' OR EXISTS(SELECT 1 FROM ${table} WHERE bucket='maintenance_cursors'
            AND key='${connectionOAuthAttemptSweepKey}' AND document->>'generation'=$4)
          ON CONFLICT(bucket,key) DO UPDATE SET document=excluded.document
            WHERE ${table}.document->>'generation'=$4 RETURNING key
      ) SELECT (SELECT count(*)::integer FROM removed) AS deleted,
        (SELECT count(*)::integer FROM advanced) AS checkpoint_advanced`, [keys, input.now, next, String(previous.generation)]);
    const row = result.rows[0];
    if (result.rows.length !== 1 || !row || !Number.isInteger(row.deleted) || row.deleted < 0 || row.deleted > keys.length || (row.checkpoint_advanced !== 0 && row.checkpoint_advanced !== 1)) throw new Error("unqualified Connection OAuth attempt sweep effects");
    return { scanned: keys.length, deleted: row.deleted };
  }
  async get<T>(bucket: string, key: string): Promise<T | undefined> {
    const r = await runQuery<{ document: T }>(
      this.client,
      `SELECT document FROM ${table} WHERE bucket=$1 AND key=$2`,
      [bucket, key],
    );
    return r.rows[0]?.document;
  }
  async put(bucket: string, key: string, record: unknown): Promise<void> {
    const [subject, other] = references(record, bucket);
    await runQuery(
      this.client,
      `INSERT INTO ${table}(bucket,key,document,subject,other_subject) VALUES($1,$2,$3::jsonb,$4,$5) ON CONFLICT(bucket,key) DO UPDATE SET document=excluded.document,subject=excluded.subject,other_subject=excluded.other_subject`,
      [bucket, key, JSON.stringify(record), subject, other],
    );
  }
  async create(bucket: string, key: string, record: unknown): Promise<boolean> {
    const [subject, other] = references(record, bucket);
    const r = await runQuery(
      this.client,
      `INSERT INTO ${table}(bucket,key,document,subject,other_subject) VALUES($1,$2,$3::jsonb,$4,$5) ON CONFLICT DO NOTHING RETURNING key`,
      [bucket, key, JSON.stringify(record), subject, other],
    );
    return r.rows.length === 1;
  }
  async consume<T>(
    bucket: string,
    key: string,
    binding: string,
    now: number,
  ): Promise<T | undefined> {
    const r = await runQuery<{ document: T }>(
      this.client,
      `DELETE FROM ${table} WHERE bucket=$1 AND key=$2 AND document->>'browserBindingHash'=$3 AND (document->>'expiresAt')::bigint>$4 RETURNING document`,
      [bucket, key, binding, now],
    );
    return r.rows[0]?.document;
  }
  async query<T>(
    bucket: string,
    field: string,
    value: string,
    limit: number,
  ): Promise<readonly T[]> {
    if (!fields.has(field) || limit > 101 || limit < 1)
      throw new TypeError("invalid_identity_record_query");
    return (
      await runQuery<{ document: T }>(
        this.client,
        `SELECT document FROM ${table} WHERE bucket=$1 AND document->>'${field}'=$2 ORDER BY key LIMIT $3`,
        [bucket, value, limit],
      )
    ).rows.map((r) => r.document);
  }
  async revokeGrants(
    field: "issuerSessionId" | "clientId" | "sid",
    value: string,
    now: number,
  ): Promise<void> {
    await runQuery(
      this.client,
      `UPDATE ${table} SET document=jsonb_set(document,'{revokedAt}',to_jsonb($1::bigint)) WHERE bucket='hosted_oidc_grants' AND document->>'${field}'=$2 AND NOT(document ? 'revokedAt')`,
      [now, value],
    );
  }
  async emailCandidates(
    address: string,
  ): Promise<readonly TakosumiAccountRecord[]> {
    return (
      await runQuery<AccountRow>(
        this.client,
        `SELECT * FROM accounts_v1.accounts WHERE ${candidatePredicate("$1", "$2")} ORDER BY subject LIMIT 3`,
        [address, address.slice(0, address.lastIndexOf("@"))],
      )
    ).rows.map(accountFromRow);
  }
  async listIdentities(
    subject: import("@takosjp/takosumi-accounts-contract").TakosumiSubject,
  ): Promise<readonly UpstreamIdentityRecord[]> {
    const rows = await runQuery<UpstreamIdentityRow>(
      this.client,
      `SELECT i.* FROM accounts_v1.upstream_identities i WHERE (i.subject=$1 OR i.subject IN(SELECT key FROM ${table} WHERE bucket='canonical_accounts' AND subject=$1)) AND NOT EXISTS(SELECT 1 FROM ${table} d WHERE d.bucket='upstream_identity_status' AND d.document ? 'disabledAt' AND d.document->>'providerId'=i.provider_id AND d.document->>'upstreamIssuer'=i.upstream_issuer AND d.document->>'upstreamSubject'=i.upstream_subject) ORDER BY i.provider_id,i.upstream_issuer,i.upstream_subject LIMIT 101`,
      [subject],
    );
    return rows.rows.map(upstreamIdentityFromRow);
  }
  async touchSession(
    sessionId: string,
    now: number,
    idleExpiresAt: number,
  ): Promise<boolean> {
    const r = await runQuery(
      this.client,
      `UPDATE accounts_v1.account_sessions SET expires_at=to_timestamp(least($1::bigint,(hosted_metadata->>'absoluteExpiresAt')::bigint)/1000.0) WHERE session_id=$2 AND hosted_metadata->>'policy'='hosted' AND expires_at>to_timestamp($3/1000.0) AND (hosted_metadata->>'absoluteExpiresAt')::bigint>$3 RETURNING session_id`,
      [idleExpiresAt, await hashSessionId(sessionId), now],
    );
    return r.rows.length === 1;
  }
  async mutateMerge(input: IdentityMergeMutation): Promise<boolean> {
    assertMergeMutation(input);
    const sessionLookups = new Map<NonNullable<IdentityMergeMutation["sessions"]>[number], string>();
    for (const proof of input.sessions ?? [])
      sessionLookups.set(proof, proof.sessionLookupHash ?? await hashSessionId(proof.sessionId!));
    let inventoryGeneration: number | null | undefined;
    if (input.reserve || input.activate) {
      const inventory = await this.get<{ generation: number }>("email_candidate_inventory", "global");
      if (inventory && (!Number.isSafeInteger(inventory.generation) || inventory.generation < 0)) return false;
      inventoryGeneration = inventory?.generation ?? null;
    }
    if (input.availabilityCheckpoint !== undefined) {
      const freshNow = readReviewedRecoveryIssuerAvailabilityCheckpoint(input.availabilityCheckpoint, input);
      if (freshNow === undefined) return false;
      input = { ...input, now: freshNow };
      try { assertMergeMutation(input); } catch { return false; }
      if (input.emailProofs?.some((proof) => proof.validUntil <= freshNow || proof.observedAt > freshNow)) return false;
    }
    const n = input.next;
    const args: unknown[] = [
      JSON.stringify(n),
      n.operationId,
      input.expectedRevision,
      n.sourceSubject,
      n.targetSubject,
      input.now,
    ];
    const bind = (value: unknown) => {
      args.push(value);
      return `$${args.length}`;
    };
    let where = `bucket='identity_merge_operations' AND key=$2 AND (document->>'revision')::integer=$3 AND document->>'sourceSubject'=$4 AND document->>'targetSubject'=$5 AND $6::bigint>=0`;
    if (
      !input.quarantine &&
      !input.restore &&
      !input.abort &&
      !input.requireRecovery
    )
      where += ` AND (document->>'expiresAt')::bigint>$6 AND NOT EXISTS(SELECT 1 FROM ${table} WHERE bucket='canonical_accounts' AND key IN($4,$5))`;
    if (input.restore)
      where += ` AND document->>'status'='quarantined' AND EXISTS(SELECT 1 FROM ${table} m WHERE m.bucket='canonical_accounts' AND m.key=$4 AND m.document->>'targetSubject'=$5 AND m.document->>'operationId'=$2)`;
    if (input.abort)
      where += ` AND document ? 'consentAt' AND document->>'status' IN('proved','reconciled','quarantined') AND NOT EXISTS(SELECT 1 FROM ${table} WHERE bucket='canonical_accounts' AND key IN($4,$5)) AND (SELECT count(*) FROM ${table} WHERE bucket='identity_merge_locks' AND key IN($4,$5) AND document->>'operationId'=$2)=2`;
    if (input.requireRecovery)
      where += ` AND document ? 'consentAt' AND document->>'status'=${bind(n.status)} AND document->>'status' IN('proved','reconciled') AND ((document->>'expiresAt')::bigint<=$6 OR EXISTS(SELECT 1 FROM ${table} r WHERE r.bucket='identity_operation_receipts' AND r.key IN(${table}.document->'sourceProof'->>'receiptId',${table}.document->'targetProof'->>'receiptId') AND (r.document->>'expiresAt')::bigint<=$6) OR EXISTS(SELECT 1 FROM ${table} e WHERE e.bucket='account_email_proofs' AND e.key IN($4,$5) AND (e.document->>'validUntil')::bigint<=$6))`;
    for (const p of input.sessions ?? []) {
      where += ` AND EXISTS(SELECT 1 FROM accounts_v1.account_sessions s WHERE s.session_id=${bind(sessionLookups.get(p)!)} AND s.subject=${bind(p.subject)} AND hosted_metadata->>'policy'='hosted' AND (hosted_metadata->>'${p.reauthentication === false ? "authTime" : "reauthenticatedAt"}')::bigint=${bind(p.authTime)} AND expires_at>to_timestamp($6/1000.0) AND (hosted_metadata->>'absoluteExpiresAt')::bigint>$6 AND coalesce((hosted_metadata->>'identityGeneration')::integer,0)=coalesce((SELECT (g.document->>'generation')::integer FROM ${table} g WHERE g.bucket='authentication_generations' AND g.key=s.subject),0))`;
    }
    for (const proof of input.emailProofs ?? [])
      where += ` AND EXISTS(SELECT 1 FROM ${table} e JOIN accounts_v1.accounts a ON a.subject=e.key WHERE e.bucket='account_email_proofs' AND e.key=${bind(proof.subject)} AND e.document=${bind(JSON.stringify(proof))}::jsonb AND a.email=${bind(proof.address)} AND a.email_verified=true)`;
    if (input.receipt)
      where += this.receiptCondition(
        input.receipt,
        n,
        input.now,
        false,
        0,
        bind,
      );
    for (const receipt of input.proofReceipts ?? [])
      where += this.receiptCondition(
        receipt,
        n,
        input.now,
        true,
        input.activate || n.status === "reconciled" ? 1 : 0,
        bind,
      );
    if (n.contextPlan)
      where += ` AND (NOT(document ? 'contextPlan') OR document->'contextPlan'=${bind(JSON.stringify(n.contextPlan))}::jsonb)`;
    else where += ` AND NOT(document ? 'contextPlan')`;
    if (input.contextPlanRecord)
      where += ` AND EXISTS(SELECT 1 FROM ${table} p WHERE p.bucket='identity_merge_context_plans' AND p.key=${bind(input.contextPlanRecord.planId)} AND p.document=${bind(JSON.stringify(input.contextPlanRecord))}::jsonb)`;
    const contexts = input.contextReceipt
      ? [input.contextReceipt]
      : (input.contextReceipts ?? []);
    if (contexts.length) {
      where += ` AND (SELECT count(*) FROM jsonb_array_elements(${bind(JSON.stringify(contexts))}::jsonb) e(value) JOIN ${table} c ON c.bucket='identity_merge_context_receipts' AND c.key=e.value->>'receiptId' WHERE c.document=e.value AND (c.document->>'identityGeneration')::integer+${bind(input.activate || n.status === "reconciled" ? 1 : 0)}=COALESCE((SELECT (g.document->>'generation')::integer FROM ${table} g WHERE g.bucket='authentication_generations' AND g.key=c.document->>'subject'),0) AND NOT EXISTS(SELECT 1 FROM ${table} x WHERE x.bucket='hosted_oidc_revoked_sessions' AND x.key=c.document->>'issuerSessionHash'))=${bind(contexts.length)}`;
      if (input.contextReceipt)
        where += ` AND NOT(document ? '${input.contextReceipt.role === "source" ? "sourceContextAcceptance" : "targetContextAcceptance"}')`;
    }
    if (input.activate)
      where += ` AND document->>'status'='reconciled' AND (SELECT count(*) FROM ${table} WHERE bucket='identity_merge_locks' AND key IN($4,$5) AND document->>'operationId'=$2)=2`;
    if (input.reserve || input.activate)
      where += ` AND NOT EXISTS(SELECT 1 FROM ${table} WHERE bucket='identity_merge_locks' AND key IN($4,$5) AND document->>'operationId'<>$2)`;
    if (input.reserve)
      where += ` AND (SELECT count(*) FROM(SELECT key FROM ${table} WHERE bucket='identity_merge_retry_pending' LIMIT ${bind(input.retryCapacity)} ) q)<${bind(input.retryCapacity)}`;
    if (input.emailProofs?.length) {
      const address = input.emailProofs[0]!.normalizedAddress;
      where += ` AND (SELECT count(*) FROM accounts_v1.accounts WHERE ${candidatePredicate(bind(address), bind(address.slice(0, address.lastIndexOf("@"))))})=2`;
    }
    const ctes = [
      `changed AS(UPDATE ${table} SET document=$1::jsonb WHERE ${where} RETURNING document)`,
    ];
    if (inventoryGeneration !== undefined) {
      ctes.unshift(
        inventoryGeneration === null
          ? `inventory_claim AS(INSERT INTO ${table}(bucket,key,document,subject,other_subject) VALUES('email_candidate_inventory','global','{"generation":1}'::jsonb,NULL,NULL) ON CONFLICT DO NOTHING RETURNING key)`
          : `inventory_claim AS(UPDATE ${table} SET document=jsonb_set(document,'{generation}',to_jsonb((document->>'generation')::bigint+1)) WHERE bucket='email_candidate_inventory' AND key='global' AND (document->>'generation')::bigint=${bind(inventoryGeneration)} RETURNING key)`,
      );
      ctes[1] = ctes[1]!.replace(
        " RETURNING document)",
        " AND EXISTS(SELECT 1 FROM inventory_claim) RETURNING document)",
      );
    }
    const insert = (
      name: string,
      bucket: string,
      key: string,
      doc: unknown,
      subject: string | null,
      other: string | null,
      strict = false,
    ) => {
      ctes.push(
        `${name} AS(INSERT INTO ${table}(bucket,key,document,subject,other_subject) SELECT ${bind(bucket)},${bind(key)},${bind(JSON.stringify(doc))}::jsonb,${bind(subject)},${bind(other)} FROM changed ${strict ? "" : "ON CONFLICT DO NOTHING"} RETURNING key)`,
      );
    };
    insert(
      "audit",
      "identity_merge_audit",
      `${n.operationId}:${n.revision}`,
      {
        operationId: n.operationId,
        sourceSubject: n.sourceSubject,
        targetSubject: n.targetSubject,
        actor: n.actor,
        policyVersion: n.policyVersion,
        decision: n.status,
        proofs: identityMergeProofAudit(n),
        consentAt: n.consentAt,
        acknowledgements: n.acknowledgements,
        undoOperationId: n.undoOperationId,
        recoveryAcknowledgements: n.recoveryAcknowledgements,
        conflict: n.conflict,
        at: input.now,
      },
      n.targetSubject,
      n.sourceSubject,
      true,
    );
    if (input.contextReceipt)
      ctes.push(
        `consume_context AS(UPDATE ${table} SET document=jsonb_set(jsonb_set(document,'{consumedByOperation}',to_jsonb($2::text)),'{consumedAt}',to_jsonb($6::bigint)) WHERE bucket='identity_merge_context_receipts' AND key=${bind(input.contextReceipt.receiptId)} AND EXISTS(SELECT 1 FROM changed) RETURNING key)`,
      );
    if (input.receipt)
      ctes.push(
        `consume_receipt AS(UPDATE ${table} SET document=jsonb_set(jsonb_set(document,'{consumedByOperation}',to_jsonb($2::text)),'{consumedAt}',to_jsonb($6::bigint)) WHERE bucket='identity_operation_receipts' AND key=${bind(input.receipt.receiptId)} AND EXISTS(SELECT 1 FROM changed) RETURNING key)`,
      );
    const advances=input.reserve||input.activate||input.quarantine||input.restore||input.abort;
    const generationGuard=advances?this.generationCtes(ctes,[n.sourceSubject,n.targetSubject],bind,{now:input.now,operationId:n.operationId,operationRevision:n.revision,reason:input.reserve?"reserve":input.activate?"activate":input.quarantine?"quarantine":input.restore?"restore":"abort"}):"true";
    if (input.reserve || input.quarantine) {
      for (const [i, subject] of [n.sourceSubject, n.targetSubject].entries())
        insert(
          `lock${i}`,
          "identity_merge_locks",
          subject,
          { operationId: n.operationId, subject },
          subject,
          null,
          !!input.reserve,
        );
      this.revokeCtes(
        ctes,
        `SELECT 1 FROM changed WHERE ${generationGuard}`,
        `subject IN($4,$5)`,
        input.now,
        bind,
      );
    }
    if (input.restore || input.abort) {
      this.revokeCtes(
        ctes,
        `SELECT 1 FROM changed WHERE ${generationGuard}`,
        `subject IN($4,$5)`,
        input.now,
        bind,
      );
      if (input.restore)
        ctes.push(
          `restore_mapping AS(DELETE FROM ${table} WHERE bucket='canonical_accounts' AND key=$4 AND document->>'operationId'=$2 AND EXISTS(SELECT 1 FROM changed) RETURNING key)`,
        );
      ctes.push(
        `release_locks AS(DELETE FROM ${table} WHERE bucket='identity_merge_locks' AND key IN($4,$5) AND document->>'operationId'=$2 AND EXISTS(SELECT 1 FROM changed) RETURNING key)`,
      );
    }
    if (input.activate)
      this.revokeCtes(
        ctes,
        `SELECT 1 FROM changed WHERE ${generationGuard}`,
        `subject IN($4,$5)`,
        input.now,
        bind,
      );
    if (input.activate)
      insert(
        "canonical",
        "canonical_accounts",
        n.sourceSubject,
        {
          sourceSubject: n.sourceSubject,
          targetSubject: n.targetSubject,
          operationId: n.operationId,
          activatedAt: input.now,
        },
        n.targetSubject,
        n.sourceSubject,
        true,
      );
    if (input.reserve)
      insert(
        "schedule_pending",
        "identity_merge_retry_pending",
        n.operationId,
        { operationId: n.operationId },
        null,
        null,
      );
    if (input.activate || input.requireRecovery || input.abort || input.restore)
      ctes.push(
        `unschedule_pending AS(DELETE FROM ${table} WHERE bucket='identity_merge_retry_pending' AND key=$2 AND EXISTS(SELECT 1 FROM changed) RETURNING key)`,
      );
    const query = `WITH ${ctes.join(",")} SELECT document FROM changed WHERE 1/CASE WHEN ${generationGuard} THEN 1 ELSE 0 END=1`;
    // The checkpoint and all captured expiry bounds are checked again after
    // preparation. This is a local precommit boundary, not server execution/2PC.
    if (input.availabilityCheckpoint !== undefined && consumeReviewedRecoveryIssuerAvailabilityCheckpoint(input.availabilityCheckpoint, input) === undefined) return false;
    try {
      return (await runQuery(this.client, query, args)).rows.length === 1;
    } catch (e) {
      if (isFinancialConflict(e)) return false;
      throw e;
    }
  }
  private receiptCondition(
    r: IdentityOperationReceiptRecord,
    op: IdentityMergeMutation["next"],
    now: number,
    consumed: boolean,
    offset: number,
    bind: (value: unknown) => string,
  ): string {
    return ` AND EXISTS(SELECT 1 FROM ${table} r WHERE r.bucket='identity_operation_receipts' AND r.key=${bind(r.receiptId)} AND r.document=${bind(JSON.stringify(r))}::jsonb AND r.document->>'operationId'=$2 AND r.document->>'sourceSubject'=$4 AND r.document->>'targetSubject'=$5 AND r.document->>'subject'=${bind(r.role === "source" ? op.sourceSubject : op.targetSubject)} AND r.document->>'role'=${bind(r.role)} AND (r.document->>'completedAt')::bigint<=$6 AND (r.document->>'expiresAt')::bigint>$6 AND (r.document->>'identityGeneration')::integer+${bind(offset)}=COALESCE((SELECT (g.document->>'generation')::integer FROM ${table} g WHERE g.bucket='authentication_generations' AND g.key=r.document->>'subject'),0) AND ${consumed ? "r.document->>'consumedByOperation'=$2" : "NOT(r.document ? 'consumedByOperation')"} AND r.document->>'browserBindingHash'=${table}.document->>'browserBindingHash' AND r.document->>'policyVersion'=${table}.document->>'policyVersion' AND r.document->>'emailDigest'=${table}.document->>'addressDigest' AND (r.document->>'startedAt')::bigint>=(${table}.document->>'createdAt')::bigint AND (r.document->>'completedAt')::bigint>=(r.document->>'startedAt')::bigint AND (r.document->>'legConsentAt')::bigint BETWEEN (r.document->>'startedAt')::bigint AND (r.document->>'completedAt')::bigint AND (r.document->>'expiresAt')::bigint<=(r.document->>'startedAt')::bigint+300000 AND (r.document->>'legConsent')::boolean=true AND r.document->>'method' IN('upstream-oauth-operation','issuer-credential-reauth') AND NOT EXISTS(SELECT 1 FROM ${table} x WHERE x.bucket='hosted_oidc_revoked_sessions' AND x.key=r.document->>'issuerSessionHash') AND EXISTS(SELECT 1 FROM accounts_v1.upstream_identities i WHERE i.provider_id=r.document->>'providerId' AND i.upstream_issuer=r.document->>'upstreamIssuer' AND i.upstream_subject=r.document->>'upstreamSubject' AND i.subject=r.document->>'subject') AND NOT EXISTS(SELECT 1 FROM ${table} d WHERE d.bucket='upstream_identity_status' AND d.document ? 'disabledAt' AND d.document->>'providerId'=r.document->>'providerId' AND d.document->>'upstreamIssuer'=r.document->>'upstreamIssuer' AND d.document->>'upstreamSubject'=r.document->>'upstreamSubject'))`;
  }
  private revokeCtes(
    ctes: string[],
    guard: string,
    subjects: string,
    now: number,
    bind: (value: unknown) => string,
  ): void {
    ctes.push(
      `sessions AS(DELETE FROM accounts_v1.account_sessions WHERE ${subjects} AND EXISTS(${guard}) RETURNING session_id)`,
    );
    for (const [name, tableName] of [
      ["codes", "authorization_codes"],
      ["access", "oauth_access_tokens"],
      ["refresh", "oauth_refresh_tokens"],
    ])
      ctes.push(
        `${name} AS(DELETE FROM accounts_v1.${tableName} WHERE (${subjects} OR ${subjects.replaceAll("subject IN", "takosumi_subject IN")}) AND EXISTS(${guard}) RETURNING ${name === "codes" ? "code_hash" : "token_hash"})`,
      );
    ctes.push(
      `grants AS(UPDATE ${table} SET document=jsonb_set(document,'{revokedAt}',to_jsonb(${bind(now)}::bigint)) WHERE bucket='hosted_oidc_grants' AND ${subjects} AND EXISTS(${guard}) RETURNING key)`,
    );
  }
  private generationCtes(
    ctes: string[], subjects: readonly string[], bind: (value: unknown) => string,
    context: { now:number; operationId:string; operationRevision:number; reason:"reserve"|"activate"|"quarantine"|"abort"|"restore"|"unlink"; legacyUnlink?:true },
  ): string {
    const guards:string[]=[];
    for (const [i, subject] of [...new Set(subjects)].entries()) {
      const sub=bind(subject),claim=`financial_epoch${i}`,scoped=`financial_epoch_scope${i}`;
      ctes.push(`${claim} AS MATERIALIZED(SELECT document FROM ${table} WHERE bucket='authentication_generations' AND key=${sub} AND EXISTS(SELECT 1 FROM changed) FOR UPDATE)`);
      const epoch=`COALESCE((SELECT (document->>'generation')::bigint FROM ${claim}),0)`;
      ctes.push(`${scoped} AS MATERIALIZED(SELECT ${sub}::text AS subject,${epoch} AS previous FROM changed)`);
      const scope=`jsonb_build_object('kind','account-generation','subject',subject,'identityGeneration',previous)`;
      // JSONB text contains formatting spaces. Physical keys use exactly the
      // shared canonical key projection, including JSON quoting of subject.
      const key=`'{"identityGeneration":'||previous::text||',"kind":"account-generation","subject":'||to_jsonb(subject)::text||'}'`;
      const cause=`${bind(financialSourceJson({kind:"identity-generation-advanced",operationId:context.operationId,operationRevision:context.operationRevision,reason:context.reason,...(context.legacyUnlink?{legacyUnlink:true}:{})}))}::jsonb||jsonb_build_object('subject',subject,'previousGeneration',previous,'nextGeneration',previous+1)`;
      const dependency=appendFinancialCloseCtes(ctes,`financial_epoch_close${i}`,`SELECT ${scope} AS scope,${key} AS key,${cause} AS cause,${bind(context.operationId)}::text AS evidence,${bind(context.now)}::bigint AS now,${bind(crypto.randomUUID())}::text AS attempt,subject FROM ${scoped}`);
      ctes.push(`generation${i} AS(INSERT INTO ${table} AS epoch(bucket,key,document,subject) SELECT 'authentication_generations',subject,jsonb_build_object('subject',subject,'generation',previous+1),subject FROM ${scoped} WHERE ${dependency} ON CONFLICT(bucket,key) DO UPDATE SET document=jsonb_set(epoch.document,'{generation}',to_jsonb((epoch.document->>'generation')::bigint+1)) WHERE (epoch.document->>'generation')::bigint=(SELECT previous FROM ${scoped}) RETURNING key)`);
      guards.push(`(SELECT count(*) FROM generation${i})=1`);
    }
    return guards.join(" AND ") || "true";
  }

  async page<T>(
    bucket: string,
    after: string | undefined,
    limit: number,
  ): Promise<readonly { key: string; record: T }[]> {
    const rows = await runQuery<{ key: string; document: T }>(
      this.client,
      `SELECT key,document FROM ${table} WHERE bucket=$1 AND key>$2 ORDER BY key LIMIT $3`,
      [bucket, after ?? "", limit],
    );
    return rows.rows.map((r) => ({ key: r.key, record: r.document }));
  }
  async compareAndSetCheckpoint(
    input: IdentityMergeRetryCheckpointMutation,
  ): Promise<boolean> {
    const { key, next } = input;
    const result =
      input.expectedRevision === undefined
        ? await runQuery(
            this.client,
            `INSERT INTO ${table}(bucket,key,document) VALUES('identity_merge_retry_checkpoints',$1,$2::jsonb) ON CONFLICT DO NOTHING RETURNING key`,
            [key, JSON.stringify(next)],
          )
        : await runQuery(
            this.client,
            `UPDATE ${table} SET document=$1::jsonb WHERE bucket='identity_merge_retry_checkpoints' AND key=$2 AND (document->>'revision')::integer=$3 RETURNING key`,
            [JSON.stringify(next), key, input.expectedRevision],
          );
    return result.rows.length === 1;
  }
  async completeUnlink(input: CredentialUnlinkMutation): Promise<boolean> {
    try {
      assertCredentialUnlinkMutation(input);
    } catch {
      return false;
    }
    const { next: n, receipt: r, now } = input;
    const old = await this.get<CredentialUnlinkIntent>(
      "credential_unlink_intents",
      n.operationId,
    );
    if (old?.status === "completed") return identityRecordsEqual(old, n);
    const args: unknown[] = [
      JSON.stringify(n),
      n.operationId,
      input.expectedRevision,
      n.subject,
    ];
    const bind = (v: unknown) => {
      args.push(v);
      return `$${args.length}`;
    };
    let condition = `bucket='credential_unlink_intents' AND key=$2 AND (document->>'revision')::integer=$3 AND document->>'status'='pending' AND (document-'status'-'revision'-'updatedAt'-'receiptId'-'acknowledgement')=${bind(JSON.stringify(unlinkImmutableContext(n)))}::jsonb AND COALESCE((SELECT (g.document->>'generation')::integer FROM ${table} g WHERE g.bucket='authentication_generations' AND g.key=$4),0)=${bind(n.identityGeneration)} AND NOT EXISTS(SELECT 1 FROM ${table} WHERE bucket='hosted_oidc_revoked_sessions' AND key=${bind(n.issuerSessionHash)}) AND NOT EXISTS(SELECT 1 FROM ${table} WHERE bucket='canonical_accounts' AND key=$4) AND NOT EXISTS(SELECT 1 FROM ${table} WHERE bucket='identity_merge_locks' AND key=$4 AND document->>'operationId' NOT IN(SELECT key FROM ${table} WHERE bucket='identity_merge_operations' AND document->>'status'='active')) AND EXISTS(SELECT 1 FROM ${table} WHERE bucket='credential_unlink_receipts' AND key=${bind(r.receiptId)} AND document=${bind(JSON.stringify(r))}::jsonb)`;
    for (const tuple of [n.removedIdentity, n.retainedIdentity])
      condition += ` AND EXISTS(SELECT 1 FROM accounts_v1.upstream_identities i WHERE i.provider_id=${bind(tuple.providerId)} AND i.upstream_issuer=${bind(tuple.upstreamIssuer)} AND i.upstream_subject=${bind(tuple.upstreamSubject)} AND COALESCE((SELECT m.document->>'targetSubject' FROM ${table} m WHERE m.bucket='canonical_accounts' AND m.key=i.subject),i.subject)=$4) AND NOT EXISTS(SELECT 1 FROM ${table} WHERE bucket='upstream_identity_status' AND key=${bind(upstreamIdentityKey(tuple))} AND document ? 'disabledAt')`;
    // All intents for this account compete on one durable security epoch. A
    // concurrent transaction waiting on this UPDATE rechecks its expected
    // value after the winner commits (Postgres EvalPlanQual), so distinct
    // reciprocal intents cannot each disable the other's retained credential.
    await this.create("authentication_generations", n.subject, {
      subject: n.subject,
      generation: 0,
    });
    const epoch = bind(n.identityGeneration);
    // Also serialize against merge reserve/activation and every old/new
    // account writer participating in the additive inventory trigger.
    await this.create("email_candidate_inventory", "global", { generation: 0 });
    const inventory =
      (
        await this.get<{ generation: number }>(
          "email_candidate_inventory",
          "global",
        )
      )?.generation ?? 0;
    const inventoryEpoch = bind(inventory);
    const ctes = [
      `inventory_claim AS(UPDATE ${table} SET document=jsonb_set(document,'{generation}',to_jsonb((document->>'generation')::bigint+1)) WHERE bucket='email_candidate_inventory' AND key='global' AND (document->>'generation')::bigint=${inventoryEpoch} AND EXISTS(SELECT 1 FROM ${table} WHERE ${condition}) RETURNING key)`,
      `security_claim AS MATERIALIZED(SELECT g.key FROM ${table} g WHERE g.bucket='authentication_generations' AND g.key=$4 AND (g.document->>'generation')::integer=${epoch} AND EXISTS(SELECT 1 FROM inventory_claim) AND EXISTS(SELECT 1 FROM ${table} WHERE ${condition}) FOR UPDATE OF g)`,
      `changed AS(UPDATE ${table} SET document=$1::jsonb WHERE ${condition} AND EXISTS(SELECT 1 FROM security_claim) RETURNING key)`,
      `consume_receipt AS(UPDATE ${table} SET document=jsonb_set(document,'{consumedByOperation}',to_jsonb($2::text)) WHERE bucket='credential_unlink_receipts' AND key=${bind(r.receiptId)} AND EXISTS(SELECT 1 FROM changed) RETURNING key)`,
    ];
    const insert = (
      name: string,
      bucket: string,
      key: string,
      record: unknown,
    ) =>
      ctes.push(
        `${name} AS(INSERT INTO ${table}(bucket,key,document,subject) SELECT ${bind(bucket)},${bind(key)},${bind(JSON.stringify(record))}::jsonb,$4 FROM changed RETURNING key)`,
      );
    insert(
      "disable",
      "upstream_identity_status",
      upstreamIdentityKey(n.removedIdentity),
      {
        ...n.removedIdentity,
        identityKey: upstreamIdentityKey(n.removedIdentity),
        canonicalSubject: n.subject,
        disabledAt: now,
        operationId: n.operationId,
      },
    );
    insert(
      "audit",
      "identity_merge_audit",
      n.operationId,
      credentialUnlinkAudit(input),
    );
    const generationGuard=this.generationCtes(ctes,[n.subject],bind,{now,operationId:n.operationId,operationRevision:n.revision,reason:"unlink"});
    this.revokeCtes(ctes, `SELECT 1 FROM changed WHERE ${generationGuard}`, "subject IN($4)", now, bind);
    try {
      return (
        (
          await runQuery(
            this.client,
            `WITH ${ctes.join(",")} SELECT key FROM changed WHERE 1/CASE WHEN ${generationGuard} THEN 1 ELSE 0 END=1`,
            args,
          )
        ).rows.length === 1
      );
    } catch (error) {
      if (isFinancialConflict(error)) return false;
      throw error;
    }
  }
  async unlink(input: UnlinkUpstreamIdentityInput): Promise<boolean> {
    const args: unknown[] = [
      input.subject,
      input.identity.providerId,
      input.identity.upstreamIssuer,
      input.identity.upstreamSubject,
      input.proof.sessionLookupHash ??
        (await hashSessionId(input.proof.sessionId!)),
      input.proof.authTime,
      input.now,
    ];
    const bind = (v: unknown) => {
      args.push(v);
      return `$${args.length}`;
    };
    const canonical = `coalesce((SELECT document->>'targetSubject' FROM ${table} m WHERE m.bucket='canonical_accounts' AND m.key=i.subject),i.subject)`;
    const identityKey = upstreamIdentityKey(input.identity);
    const status = {
      identityKey,
      ...input.identity,
      canonicalSubject: input.subject,
      disabledAt: input.now,
      operationId: input.operationId,
    };
    const condition = `EXISTS(SELECT 1 FROM accounts_v1.upstream_identities i WHERE i.provider_id=$2 AND i.upstream_issuer=$3 AND i.upstream_subject=$4 AND ${canonical}=$1) AND EXISTS(SELECT 1 FROM accounts_v1.upstream_identities i WHERE ${canonical}=$1 AND NOT(i.provider_id=$2 AND i.upstream_issuer=$3 AND i.upstream_subject=$4) AND NOT EXISTS(SELECT 1 FROM ${table} d WHERE d.bucket='upstream_identity_status' AND d.document ? 'disabledAt' AND d.document->>'providerId'=i.provider_id AND d.document->>'upstreamIssuer'=i.upstream_issuer AND d.document->>'upstreamSubject'=i.upstream_subject)) AND EXISTS(SELECT 1 FROM accounts_v1.account_sessions WHERE session_id=$5 AND subject=$1 AND hosted_metadata->>'policy'='hosted' AND (hosted_metadata->>'reauthenticatedAt')::bigint=$6 AND expires_at>to_timestamp($7/1000.0) AND (hosted_metadata->>'absoluteExpiresAt')::bigint>$7 AND coalesce((hosted_metadata->>'identityGeneration')::integer,0)=coalesce((SELECT (g.document->>'generation')::integer FROM ${table} g WHERE g.bucket='authentication_generations' AND g.key=$1),0)) AND NOT EXISTS(SELECT 1 FROM ${table} WHERE bucket='identity_merge_locks' AND key=$1 AND document->>'operationId' NOT IN(SELECT key FROM ${table} WHERE bucket='identity_merge_operations' AND document->>'status'='active'))`;
    const ctes = [
      `changed AS(INSERT INTO ${table}(bucket,key,document,subject) SELECT 'upstream_identity_status',${bind(identityKey)},${bind(JSON.stringify(status))}::jsonb,$1 WHERE ${condition} ON CONFLICT DO NOTHING RETURNING key)`,
    ];
    const generationGuard=this.generationCtes(ctes,[input.subject],bind,{now:input.now,operationId:input.operationId,operationRevision:0,reason:"unlink",legacyUnlink:true});
    this.revokeCtes(
      ctes,
      `SELECT 1 FROM changed WHERE ${generationGuard}`,
      `subject IN($1)`,
      input.now,
      bind,
    );
    ctes.push(
      `audit AS(INSERT INTO ${table}(bucket,key,document,subject) SELECT 'identity_merge_audit',${bind(input.operationId)},${bind(JSON.stringify({ operationId: input.operationId, subject: input.subject, decision: "credential_unlinked", identityKey, at: input.now }))}::jsonb,$1 FROM changed RETURNING key)`,
    );
    await this.create("credential_generations", input.subject, {
      subject: input.subject,
      revision: 0,
    });
    const generation = await this.get<{ revision: number }>(
      "credential_generations",
      input.subject,
    );
    ctes.unshift(
      `unlink_claim AS(UPDATE ${table} SET document=jsonb_set(document,'{revision}',to_jsonb(${bind((generation?.revision ?? 0) + 1)}::integer)) WHERE bucket='credential_generations' AND key=$1 AND (document->>'revision')::integer=${bind(generation?.revision ?? 0)} AND ${condition} RETURNING key)`,
    );
    ctes[1] = ctes[1].replace(
      `WHERE ${condition}`,
      `WHERE ${condition} AND EXISTS(SELECT 1 FROM unlink_claim)`,
    );
    try {
      return (
        (
          await runQuery(
            this.client,
            `WITH ${ctes.join(",")} SELECT key FROM changed WHERE 1/CASE WHEN ${generationGuard} THEN 1 ELSE 0 END=1`,
            args,
          )
        ).rows.length === 1
      );
    } catch (e) {
      if (isFinancialConflict(e)) return false;
      throw e;
    }
  }
}

function references(value: unknown, bucket: string): readonly [string | null, string | null] {
  const r = value as Record<string, unknown>;
  const context = (bucket === ownerContextBucket ? r.context : bucket === ownerReceiptBucket ? r.receipt : undefined) as Record<string, unknown> | undefined;
  return [
    ((context?.targetAccountId ?? r.subject ?? r.targetSubject ?? r.canonicalSubject) as string) ?? null,
    ((context?.sourceAccountId ?? r.sourceSubject) as string) ?? null,
  ];
}
/** Mirrors tokenFromRow: native columns override hosted metadata, absent optional
 * native fields remove a same-named metadata property. No oidc_clients table is
 * joined: official clients may be immutable source registrations. */
function financialTokenProjection(alias: string): string {
  const overwritten=["clientId","audience","scope","subject","takosumiSubject","capsuleId","workspaceId","role","interfaceId","interfaceBindingId","interfaceResolvedRevision","expiresAt"];
  return `(COALESCE(${alias}.hosted_metadata,'{}'::jsonb)-ARRAY[${overwritten.map(k=>`'${k}'`).join(",")}]::text[] || jsonb_build_object('clientId',${alias}.client_id,'scope',${alias}.scope,'subject',${alias}.subject,'expiresAt',(extract(epoch FROM ${alias}.expires_at)*1000)::bigint) || jsonb_strip_nulls(jsonb_build_object('audience',${alias}.audience,'takosumiSubject',${alias}.takosumi_subject,'capsuleId',${alias}.capsule_id,'workspaceId',${alias}.workspace_id,'role',${alias}.role,'interfaceId',${alias}.interface_id,'interfaceBindingId',${alias}.interface_binding_id,'interfaceResolvedRevision',${alias}.interface_resolved_revision)))`;
}

/** One actual parent-key UPSERT serializes absent enrollment and revocation.
 * RETURNING is the only source of the closing raw/outbox records; a SELECT of
 * the earlier statement snapshot cannot observe a concurrently inserted head.
 * Already-closed rows are not updated or returned, so replay never requeues. */
function appendFinancialCloseCtes(ctes: string[], name: string, scopeQuery: string): string {
  const input=`${name}_input`,current="parent.document",head=`(${current}->'head')`;
  ctes.push(`${input} AS MATERIALIZED(${scopeQuery})`);
  const field=(key:string)=>`(SELECT ${key} FROM ${input})`;
  const eventRef=`(${head}->>'affectedRef')||'/closed'`;
  const raw=`jsonb_build_object('v',1,'eventRef',${eventRef},'registrationRef',${head}->>'registrationRef','incarnation',${head}->>'incarnation','sequence',(${head}->>'sequence')::bigint+1,'previousEventRef',${head}->>'lastEventRef','kind','close','affectedRef',${head}->>'affectedRef','evidenceRef',${field("evidence")})`;
  const record=`jsonb_build_object('raw',${raw},'parent',${current}->'scope','parentRevision',(${head}->>'revision')::bigint+1,'cause',${field("cause")},'capturedAt',${field("now")})`;
  const changed=`jsonb_build_object('scope',${current}->'scope','closed',true,'head',${head}||jsonb_build_object('state','closed','revision',(${head}->>'revision')::bigint+1,'sequence',(${head}->>'sequence')::bigint+1,'lastEventRef',${eventRef},'updatedAt',${field("now")}),'lastRaw',${record},'closureAttemptId',${field("attempt")})`;
  const valid=`${current}->'scope'=${field("scope")} AND ${current}->'closed'='false'::jsonb AND ${head}->'scope'=${current}->'scope' AND ${head}->>'state'='open' AND (${head}->>'sequence')::bigint BETWEEN 1 AND 9007199254740990 AND (${head}->>'revision')::bigint BETWEEN 0 AND 9007199254740990 AND (${head}->>'updatedAt')::bigint<=${field("now")} AND ${head}->>'lastEventRef' IS NOT NULL AND ${current}->'lastRaw'->'parent'=${current}->'scope' AND (${current}->'lastRaw'->>'parentRevision')::bigint=(${head}->>'revision')::bigint AND (${current}->'lastRaw'->>'capturedAt')::bigint=(${head}->>'updatedAt')::bigint AND ${current}->'lastRaw'->'raw'->>'kind'='advance' AND ${current}->'lastRaw'->'raw'->>'eventRef'=${head}->>'lastEventRef' AND (${current}->'lastRaw'->'raw'->>'sequence')::bigint=(${head}->>'sequence')::bigint AND ${current}->'lastRaw'->'raw'->>'affectedRef'=${head}->>'affectedRef' AND ${current}->'lastRaw'->'raw'->>'registrationRef'=${head}->>'registrationRef' AND ${current}->'lastRaw'->'raw'->>'incarnation'=${head}->>'incarnation' AND EXISTS(SELECT 1 FROM ${table} idx WHERE idx.bucket='${financialSourceBuckets.affected}' AND idx.key=${head}->>'affectedRef' AND idx.document=jsonb_build_object('affectedRef',${head}->>'affectedRef','scope',${current}->'scope','registrationRef',${head}->>'registrationRef','incarnation',${head}->>'incarnation')) AND EXISTS(SELECT 1 FROM ${table} original WHERE original.bucket='${financialSourceBuckets.raw}' AND original.key=${head}->>'lastEventRef' AND original.document=${current}->'lastRaw') AND EXISTS(SELECT 1 FROM ${table} registration WHERE registration.bucket='${financialSourceBuckets.registrations}' AND registration.key=${head}->>'registrationRef' AND registration.document->>'registrationRef'=${head}->>'registrationRef' AND registration.document->>'incarnation'=${head}->>'incarnation')`;
  ctes.push(`${name} AS(INSERT INTO ${table} AS parent(bucket,key,document,subject) SELECT '${financialSourceBuckets.parents}',key,jsonb_build_object('scope',scope,'closed',true,'closureAttemptId',attempt),subject FROM ${input} ON CONFLICT(bucket,key) DO UPDATE SET document=CASE WHEN ${valid} THEN ${changed} ELSE (${field("attempt")}||'-invalid-financial-parent')::jsonb END,subject=COALESCE(parent.subject,excluded.subject) WHERE NOT COALESCE((parent.document->>'closed')::boolean,false) RETURNING document,subject)`);
  const closing=`${name}_closing`;
  ctes.push(`${closing} AS MATERIALIZED(SELECT p.document,p.subject,r.document AS registration FROM ${name} p LEFT JOIN ${table} r ON r.bucket='${financialSourceBuckets.registrations}' AND r.key=p.document->'head'->>'registrationRef' WHERE p.document->>'closureAttemptId'=${field("attempt")} AND jsonb_typeof(p.document->'head')='object')`);
  ctes.push(`${name}_raw AS(INSERT INTO ${table} AS existing(bucket,key,document,subject) SELECT '${financialSourceBuckets.raw}',document->'lastRaw'->'raw'->>'eventRef',CASE WHEN registration IS NULL THEN (${field("attempt")}||'-missing-financial-registration')::jsonb ELSE document->'lastRaw' END,subject FROM ${closing} ON CONFLICT(bucket,key) DO UPDATE SET document=excluded.document WHERE existing.document=excluded.document RETURNING key)`);
  const registration=`(document->'head'->>'registrationRef')`,ref=`(document->'lastRaw'->'raw'->>'eventRef')`;
  const pendingKey=`'['||to_jsonb(${registration})::text||','||to_jsonb(${ref})::text||']'`;
  ctes.push(`${name}_pending AS(INSERT INTO ${table} AS existing(bucket,key,document,subject) SELECT '${financialSourceBuckets.pending}',${pendingKey},jsonb_build_object('registration',registration,'eventRef',${ref},'createdAt',${field("now")}),subject FROM ${closing} ON CONFLICT(bucket,key) DO UPDATE SET document=excluded.document WHERE existing.document=excluded.document RETURNING key)`);
  ctes.push(`${name}_checked AS MATERIALIZED(SELECT 1/CASE WHEN (SELECT count(*) FROM ${name}_raw)=(SELECT count(*) FROM ${closing}) AND (SELECT count(*) FROM ${name}_pending)=(SELECT count(*) FROM ${closing}) THEN 1 ELSE 0 END AS valid)`);
  return `(SELECT valid FROM ${name}_checked)=1`;
}
function isFinancialConflict(error: unknown): boolean {
  return !!error && typeof error==="object" && "code" in error && ["23505","22012","40001","40P01"].includes(String(error.code));
}
