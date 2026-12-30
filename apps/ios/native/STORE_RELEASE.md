# iOS Store release checks

Use the LingxiCodeStore scheme and StoreRelease configuration. Regenerate the Xcode project from project.yml after changes. Verify these conditions on the signed archive and the intended backend before submission.

## Primary account

StoreRelease and FullRelease default to email and password. StoreDebug and FullDebug expose Apple and Google together. Dataset configurations have no Apple entitlement and leave both off. The social login switch is a build setting, independent of model provider accounts.

**Existing social sign-in continuity is a release gate.** Verify the Apple entitlement for the exact bundle ID, Firebase Apple and Google provider setup, private relay mail delivery, and Apple revocation during deletion. After both providers pass, set `LINGXI_SOCIAL_LOGIN_ENABLED=YES` for the archive and check `LingxiSocialLoginEnabled` in the built Info.plist. Exercise existing users of each provider, user cancellation and provider-disabled failures. A disabled-provider response removes both buttons for that process. Relaunching checks the build setting again. No account is silently linked or recreated.

The recovery button requests a password reset at the account’s existing email, including an Apple relay address when applicable. Verify actual mail delivery and that the original Firebase UID and data survive. Do not release an email-only build to existing social users without demonstrated recovery. Check the authenticated deletion page from both the account and privacy screens, including confirmation, session invalidation, and token revocation.

## Privacy manifest evidence

The app and Live Activity extension have separate manifests in `Privacy/`. Use the [Apple required-reason API list](https://developer.apple.com/documentation/bundleresources/app-privacy-configuration/nsprivacyaccessedapitypes/nsprivacyaccessedapitype) when reviewing changes.

| API | Reason | Current use |
| --- | --- | --- |
| User defaults | CA92.1 | App-private preferences, draft state and consent decisions |
| File metadata | C617.1, 3B52.1 | Inbox and export caches, metadata of files explicitly granted through the document picker |
| Disk space | E174.1 | ProjectSynchronizer checks capacity before writing files |
| Boot time | 8FFB.1, 35F9.1 | AVAudioEngine capture timestamps and elapsed time for simulator onboarding measurements |

The Widget displays activity state and deep links. No direct collection or required-reason API was identified in its Swift sources. App declarations cover sign-in, push binding, shared content, selected AI inputs and safety reports. Review the [aggregated Archive Privacy Report](https://developer.apple.com/documentation/bundleresources/describing-data-use-in-privacy-manifests) for embedded SDKs, static libraries, Firebase diagnostics, and the actual services and retention in the release. Verify that the public plist contains only the reviewed cron and conversation background identifiers and no local-app calendar, contacts or location permission strings.

## Consent and reports

Run `python3 scripts/tests/test_ios_store_release.py -v` from the product root for offline checks. Use an ordinary release build to verify consent, including first send, cancel with draft retained, provider and fallback changes, remote desktop routes, cloud voice, scheduled execution, approval after revocation, offline outbox replay, account switches and automatic replies. Confirm desktop and hosted Bot operators disclose and enforce their actual provider configuration. Revoking the phone’s local sharing choices cannot withdraw data already sent. Stop existing jobs and disable server-side auto-replies separately.

Exercise signed-in and guest reporting against the deployed first-party endpoint and verify the matching receipt with the moderation team. Confirm declined submissions send nothing and that identifiers are sent only when selected. Confirm terms, privacy and deletion links resolve publicly.
