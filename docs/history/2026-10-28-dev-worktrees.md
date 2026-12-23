# Dev worktree consolidation

2026-10-28. Local-only consolidation; this branch has not been pushed.

Bot, Local App and its shared working copies, Chat, Computer Use, and active context/platform/media sessions are excluded by the user. Their original worktrees and branches remain available.

The retired copies below are already delivered or superseded by current main. Original drafts are reachable through the dev merge history and recovery refs; obsolete drafts were preserved as history rather than replacing newer active implementations.

| Retired worktree | Recovery commit | Resolution |
| --- | --- | --- |
| `.worktrees/android-gradle-ffi-delivery` | `ff2797e03e2dcf06528d235ffa5c54e76198a1eb` | integrated |
| `.worktrees/android-model-ui-20261024` | `bc567aaae6903d83e55fbe14de49f327ffae83fd` | historical-snapshot |
| `.worktrees/i18n-main-delivery-20261025` | `598d87786cc0f58d7e3c4c484da8520396e7d8c4` | integrated |
| `worktrees/create-project-ui` | `2daf49d70eeee25e9194e6ccc36ae1133a4c749d` | integrated |
| `worktrees/session-storage-recovery-app` | `8a659e857cf37785555adad9c04030e21e94838f` | historical-snapshot |
| `worktrees/session-storage-recovery-main-delivery` | `612783f9e9fc39ecb51d229feb74e959c4f3e08d` | integrated |
| `worktrees/workspace-session-307-app` | `03da42f633d55b8846c3b76f8e63947a5534bb1c` | integrated |

Recovery example: `git show <recovery-commit>:<repository-relative-file>`.

Local signing files, local.properties, and local Cargo configuration were kept outside Git in `/Users/luolingfeng/lingxi/acceptance/worktree-consolidation-20261028/local-files/`. The manifest and validation logs are in the parent acceptance directory.

Remaining validation concerns belong to the excluded owning sessions; historical snapshots are not new platform/device acceptance.

Validation: 168 session/catalog/workspace/model-placement tests passed. Desktop Node and renderer type checks passed after applying the independent account-theme token fix.
