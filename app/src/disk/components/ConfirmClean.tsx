import { formatBytes } from "../format";
import { dt, useLang } from "../i18n";

export type CleanKind =
  | "cache"
  | "manual"
  | "model"
  | "environment"
  | "userfile"
  | "mixed"
  | "app"
  | "worktree"
  | "build"
  | "sandbox"
  | "docker"
  | "system";

export interface ConfirmRequest {
  kind: CleanKind;
  title: string;
  /// What will actually be removed, shown as a list.
  items: string[];
  bytes: number;
  partial?: boolean;
  /// Extra caution text for items Env-Tools rates as needing review.
  risky?: boolean;
  /// Locations that need administrator permission; Windows will ask for it.
  admin?: string[];
}

const CONSEQUENCE: Record<CleanKind, string> = {
  mixed: "Selected personal files will be moved. Temporary folders stay in place and keep anything changed in the last 24 hours.",
  cache: "Tools usually rebuild this cache on the next build or install. That may need a network connection and take longer.",
  manual: "These files require a manual reinstall. Check the recovery steps before continuing.",
  model: "Projects may stop working until you download these models again. Keep a copy of custom weights and models that are no longer available.",
  environment:
    "Removing an environment deletes the packages installed inside it. Any project still using it will need the environment recreated before it runs again.",
  userfile:
    "These are your own files, not cache. Nothing will download them again. Archive them instead if you are not certain you want them gone.",
  app: "This removes the application along with the support files you selected. Anything the app stored that you did not select stays on disk.",
  docker: "This is Docker's virtual disk, not a cache. It holds your images, containers and volumes, including any databases stored in them. To free space without removing the disk, use Docker cleanup in System space.",
  system:
    "These are temporary files, crash reports and download caches that the system and your programs create again as needed. Env-Tools moves what is inside each folder and keeps the folder itself. Anything a running program has open, or that changed in the last day, stays where it is.",
  worktree:
    "These are spare checkouts of a repository. Their branches stay in git, so git worktree add recreates any of them. Env-Tools checks each one again just before moving it and skips any that gained new work since the scan, then runs git worktree prune so git forgets the folders that are gone.",
  build:
    "These are folders your build tools create inside your projects: installed packages, compiler output and caches. Your source files are not touched. Each one comes back by running its install or build command, listed for every folder; virtual environments and CMake folders need extra steps and are rated Caution. Env-Tools checks each folder again just before moving it and skips any that a dev server or build tool is using.",
  sandbox:
    "These are folders inside the private storage of apps from the Microsoft Store or the Mac App Store. Caches and temporary files are made again by the app; anything marked Caution (sign-in cookies, data of an app that is no longer installed) is not. Env-Tools checks each folder again just before moving it, skips any whose app is running, and keeps the folders an app expects to find, moving only what is inside them.",
};

export default function ConfirmClean({
  request,
  onConfirm,
  onCancel,
  busy,
}: {
  request: ConfirmRequest;
  onConfirm: () => void;
  onCancel: () => void;
  busy?: boolean;
}) {
  useLang();

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label={request.title}
      onClick={busy ? undefined : onCancel} onKeyDown={e => { if (!busy && e.key === "Escape") onCancel(); }}>
      <div className="modal confirm-clean" onClick={(e) => e.stopPropagation()}>
        <h3 className="modal-title">{request.title}</h3>

        <p className="modal-body">{dt(CONSEQUENCE[request.kind])}</p>

        {request.risky && (
          <p className="modal-warn">{dt("Env-Tools rates this one as worth reviewing first — it may hold data that is not reproducible. Open it and check before you continue.")}</p>
        )}

        {request.admin && request.admin.length > 0 && (
          <p className="modal-body">{dt("Windows will ask for administrator permission once, to clean {paths}. Env-Tools itself keeps running without it.", { paths: request.admin.join(", ") })}</p>
        )}

        <div className="modal-items">
          {request.items.map((i, index) => (
            <code key={index} className="modal-item" title={i}>{i}</code>
          ))}
        </div>

        <div className="modal-total">
          <span>{dt("Estimated size")}</span>
          <strong>{request.partial
            ? request.bytes ? dt("At least {size}", { size: formatBytes(request.bytes) }) : dt("Size unknown")
            : formatBytes(request.bytes)}</strong>
        </div>

        <p className="modal-foot">{dt("You can restore items from the Trash. Space is freed when you empty it.")}</p>

        <div className="modal-actions confirm-clean-actions">
          <button type="button" autoFocus onClick={onCancel} disabled={busy}>
            {dt("No, keep it")}
          </button>
          <button type="button" className="btn-danger" onClick={onConfirm} disabled={busy}>
            {dt(busy ? "Working…" : "Yes, move to Trash")}
          </button>
        </div>
      </div>
    </div>
  );
}
