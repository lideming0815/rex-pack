import type { HostSpec } from "../protocol/host.ts";

type Applied = {
  approvalPolicy: unknown;
  approvalsReviewer: string;
  sandbox: { type: string; networkAccess?: boolean | undefined };
};

export function codexPolicy({ approvals, jobDir }: Pick<HostSpec, "approvals" | "jobDir">) {
  if (approvals === "full-access") {
    return {
      thread: { approvalPolicy: "never", approvalsReviewer: "user", sandbox: "danger-full-access" },
      sandboxPolicy: { type: "dangerFullAccess" },
      mismatch: ({ approvalPolicy, sandbox }: Applied) =>
        approvalPolicy === "never" && sandbox.type === "dangerFullAccess"
          ? null
          : "danger-full-access with approvalPolicy never",
    };
  }
  const reviewer = approvals === "auto" ? "auto_review" : "user";
  const config = { "sandbox_workspace_write.network_access": false };
  const tmp = { excludeSlashTmp: false, excludeTmpdirEnvVar: false };
  return {
    thread: { approvalPolicy: "on-request", approvalsReviewer: reviewer, sandbox: "workspace-write", config },
    sandboxPolicy: { type: "workspaceWrite", writableRoots: [jobDir], networkAccess: false, ...tmp },
    mismatch: ({ approvalPolicy, approvalsReviewer, sandbox }: Applied) =>
      approvalPolicy === "on-request" &&
      approvalsReviewer === reviewer &&
      sandbox.type === "workspaceWrite" &&
      sandbox.networkAccess === false
        ? null
        : `on-request approval with reviewer ${reviewer} and workspace-write sandboxing`,
  };
}
