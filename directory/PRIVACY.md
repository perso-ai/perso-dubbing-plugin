# Perso Dubbing plugin data handling

## Scope and source of this notice

This submission-branch notice incorporates operator confirmations supplied on October 29, 2026. It supplements the Perso Privacy Policy effective June 26, 2026 and Terms of Use effective October 22, 2026; it does not replace or amend them. The operator confirms that the product's common terms and retention/deletion rules also apply to API use.

Client behavior below refers to the submission source version 0.8.16-claude.10. Service-operation statements identified as operator confirmations come from the operator's responses supplied for this review. They are not an independent inspection of cloud settings. Items not yet established are listed separately in [open operational items](REVIEW.md#open-operational-items).

## 1. Requested operations and data

Dubbing, lip-sync, transcription and audio separation send selected media or source URLs to Perso services. Media may contain faces, voices or other personal information. Results and project metadata may be stored in the Perso workspace; local outputs and resume files may remain in the selected output directory. Use content and voices you have permission to process.

Authenticated API requests use the configured Perso HTTPS API origin, by default https://api.perso.ai. The client checks the destination before attaching the API key and checks redirects before following them. Storage uploads and project downloads can use signed HTTPS URLs returned by the API. The client does not attach the Perso API key to those storage requests. It rejects upload redirects and checks the HTTPS scheme and absence of embedded user credentials on every project download redirect. Requested service processing is separate from usage analytics.

## 2. Voice cloning, lip-sync and generation processing

The operator clarified that the input processing described as "learning" in voice cloning and lip-sync means individual processing to generate the requested result. It is not a statement that those inputs are reused to retrain a shared model. The operator reports that inputs are not used for that described learning outside voice cloning and lip-sync.

The operator reports that refusing this required processing prevents service use, with no exception and no separate rules by content category. The precise scope of the service restriction is recorded in the [open operational items](REVIEW.md#open-operational-items). This notice does not present a processing-free option for the same requested generation.

Privacy Policy Article 1 and Terms Article 4 contain broader permission for learning or improvement uses. The Terms also provide a right to refuse learning consent, with possible restrictions on certain services. The operator's description of current generation processing does not amend those published clauses or establish a blanket no-training guarantee for every provider.

Terms Article 5 limits biometric use to essential service provision and specifies encrypted, separate storage, prompt destruction after the service purpose is fulfilled, and a destruction-request right. Article 29(5) restricts access to private user-generated content, subject to legal exceptions. These are published service commitments; they do not describe encryption of the local API-key file.

## 3. Local credentials and state

This edition uses its own ~/.perso-claude/credentials file. The first cloud operation offers browser sign-in with a temporary local callback or file-based registration. No session-start action, shared credential file or environment override is used. Windows uses Windows DPAPI for the credential file. On macOS/Linux, the key is plaintext and the file is created with mode 0600. File permissions are not encryption. Never paste a key into chat.

Local state can also include installation/account identifiers, workspace and plan information and local processing state. Uninstalling the plugin does not guarantee removal of this state or downloaded outputs.

## 4. Analytics and attribution

Analytics are enabled by default. Events are sent to Amplitude at https://api2.amplitude.com/2/httpapi. The EU Amplitude endpoint is also supported. Local collectors are disabled. The installation ID is generated locally and kept separate from other Perso clients. Analytics requests do not follow redirects. The fixed publisher-owned Amplitude ingestion key is public and separate from the Perso API credential; this submission build does not read a user-supplied Amplitude key.

Event fields can include a random installation ID, account userSeq when resolved, workspace ID, plan, application/agent version, OS, locale-derived language/country, operation type, media duration, selected options, outcome and error category. These identifiers can link activity and are not described as anonymous. The telemetry implementation is intended to exclude Perso API keys, media content, filenames, subtitle text and email addresses. Requested Perso service operations may still process such data.

Runtime names supplied with --host are restricted to known agent labels. Error-code telemetry accepts short Perso code formats, HTTP statuses and known local error tokens; other values are omitted before transmission. This filtering applies to analytics and preserves the original processing and retry errors. Resume-reason analytics accept only the known manual, quota, rejected and download categories. Unrecognized text from a local resume file is omitted from analytics without changing the stored state or resume behavior.

Installation and first-use analytics can be sent when a worker runs. This edition does not start a website attribution receiver, read website campaign data or run a session-start hook.

## 5. Infrastructure, other connections and controls

The operator describes an Azure-based cloud environment operated on a Korean basis with cloud encryption in use. This is an operator statement about the service environment, not a guarantee that every provider, transfer, backup or administrative access is confined to Korea.

Privacy Policy Article 6 names Azure storage/IT operations and Amplitude analytics, among other providers. Article 7 lists US transfers involving Google, ESTsoft, Stripe and Microsoft. Transfer-refusal requests can be sent to privacy@estsoft.com, with possible loss of the relevant service access.

Browser sign-in uses https://developers.perso.ai by default. Some operations require a local installation of ffmpeg and ffprobe. The plugin does not install packages or check npm for updates.

Set PERSO_NO_TELEMETRY=1 before launching Claude to disable plugin analytics. This does not erase past activity, disable website analytics or stop API traffic required for a requested job.

## 6. Common product and API retention rules

The operator confirms that product retention and deletion rules apply equally to API use. Privacy Policy Articles 2 and 5 state the following category-specific periods: membership information, one month after withdrawal; internal dispute records, one month after processing ends, subject to statutory retention; contracts/payments, tax and electronic financial transaction records, five years; consumer disputes, three years; advertising records, six months; access records, three months.

Terms Article 26(4) specifies immediate deletion on agreement termination, subject to legal and Privacy Policy retention exceptions. Article 29(8) specifies deletion of created/uploaded content when a member has not used the Service for over one year. The latter is an inactivity trigger, not a one-year maximum for all data. Subscription cancellation alone is not necessarily agreement termination. The Privacy Policy does not set a fixed duration for media during ordinary active use.

Privacy Policy Article 4 separately describes website behavioral-data retention until consent withdrawal or membership termination. The three-month access-record period is not automatically a period for every API log. Terms Article 35 provides a 45-day rights-request response period, extendable by 45 days, in its US/California provisions; this is not a global deadline for erasing backups.

## 7. Requests and local cleanup

Privacy Policy Articles 5 and 9 provide for destruction of unnecessary data, segregation of legally retained records, and access, correction, deletion and suspension requests. Withdrawal is requested through Account Settings > Membership Withdrawal. Contact support@perso.ai for service requests and privacy@estsoft.com for privacy inquiries. Identity verification and legal exceptions apply.

Disabling analytics is not a deletion request. Removing a local credential file does not revoke the API key or delete remote projects. To stop local credential reuse, stop active plugin processes and remove ~/.perso-claude/credentials. Request key revocation separately through the service or support.

Review local ~/.perso-claude state and selected output/resume files before removing them. Outputs may be stored elsewhere. Uninstalling the plugin or withdrawing the service account is not a verified procedure for cleaning up all local files.

## Published sources

- [Perso Privacy Policy](https://info.perso.ai/policy-perso-saas/policy/privacy-policy-en/docs/260619.html), effective June 26, 2026.
- [Perso Terms of Use](https://info.perso.ai/policy-perso-saas/policy/terms-of-service-en/docs/261015.html), effective October 22, 2026.
