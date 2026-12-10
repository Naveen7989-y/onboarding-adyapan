"use client";
import { useEffect, useState } from "react";
import {
  Eye,
  EyeOff,
  FileText,
  ShieldCheck,
} from "lucide-react";
import { request, fileUrl, form, RequestError } from "./client";
import {
  standardDocuments,
  signedPolicySlot,
  rosterGroup,
  type RosterRow,
  profileValues,
  statuses,
  statusDate,
  type Invitation,
} from "@shared/model";
import HrRoster, { type RosterView } from "./HrRoster";
import IssuedOffer from "./IssuedOffer";
import type { Permission } from "@shared/hr";
const initialView: RosterView = { group: "awaiting", search: "", year: "", month: "", page: 1, size: 10 };

function SecretField({
  label,
  name,
  autoComplete,
  maxLength,
  spellCheck,
}: {
  label: string;
  name: string;
  autoComplete?: string;
  maxLength?: number;
  spellCheck?: boolean;
}) {
  const [visible, setVisible] = useState(false);
  return (
    <label>
      {label}
      <span className="secret-field">
        <input
          required
          type={visible ? "text" : "password"}
          name={name}
          autoComplete={autoComplete}
          maxLength={maxLength}
          spellCheck={spellCheck}
        />
        <button
          type="button"
          className="secret-toggle"
          aria-label={`${visible ? "Hide" : "Show"} ${label.toLowerCase()}`}
          aria-pressed={visible}
          onClick={() => setVisible((v) => !v)}
        >
          {visible ? <EyeOff size={17} aria-hidden="true" /> : <Eye size={17} aria-hidden="true" />}
        </button>
      </span>
    </label>
  );
}

export default function Workspace() {
  const [permissions, setPermissions] = useState<Permission[]>([]);
  const [rows, setRows] = useState<RosterRow[] | null>(null),
    [inv, setInv] = useState<Invitation | null>(null),
    [create, setCreate] = useState(false);
  const [working, setWorking] = useState(false),
    [loading, setLoading] = useState(true),
    [error, setError] = useState(""),
    [notice, setNotice] = useState(""),
    [view, setView] = useState(initialView);
  async function list() {
    const me: { permissions: Permission[] } = await request("me");
    setPermissions(me.permissions);
    if (!me.permissions.includes("invite")) setView(v=>({...v,group:"received"}));
    const records: RosterRow[] = await request("list");
    setRows(records);
    return records;
  }
  async function open(id: string) {
    setInv(await request("record?id=" + id));
    setCreate(false);
  }
  useEffect(() => {
    list()
      .catch((e) => {
        if (!e.message.includes("Sign in")) setError(e.message);
      })
      .finally(() => setLoading(false));
  }, []);
  async function run(job: () => Promise<void>) {
    setWorking(true);
    setError("");
    setNotice("");
    try {
      await job();
    } catch (e) {
      if (e instanceof RequestError && [401,428].includes(e.status)) {
        setRows(null); setInv(null); setCreate(false); setPermissions([]);
      }
      setError((e as Error).message);
    } finally {
      setWorking(false);
    }
  }
  async function update(action: string, data: FormData) {
    data.set("revision", inv!.revision);
    data.set("id", inv!.id);
    const result = await request(action, data);
    await open(inv!.id);
    await list();
    setNotice(
      result.warning ||
        (action === "correct"
          ? "Correction requested."
          : action === "issue"
            ? "The signed offer is ready."
            : "Notification sent."),
    );
  }

  const signedOffer = inv?.files.find(f => f.slot === "signed");
  const received = inv && rosterGroup(inv) === "received";
  const reviewDocuments = inv ? [...inv.requirements, ...inv.policies.map(signedPolicySlot)
    .filter(slot => inv.files.some(file => file.slot === slot.id))] : [];
  if (loading) return (
    <main className="workspace-loading">
      <div className="workspace-loading-status" role="status">
        <span className="workspace-loading-mark" aria-hidden="true">
          <img src="/adyapan.png" alt="" width={36} height={36} />
        </span>
        Loading workspace…
      </div>
    </main>
  );
  return (
    <main className={rows ? "shell hr-main" : "narrow"}>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="notice">
          {notice}
        </p>
      )}
      {rows === null ? (
        <section className="panel verify">
          <div className="large-icon">
            <ShieldCheck />
          </div>
          <div className="eyebrow">People Operations</div>
          <h1>HR sign in</h1>
          <p>
            Sign in with your work email, password and personal access key to manage onboarding.
          </p>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const data = new FormData(e.currentTarget);
              void run(async () => {
                await request("hr-login", data);
                  setLoading(true);
                  try { await list(); } finally { setLoading(false); }
              });
            }}
          >
            <label>
              Work email
              <input
                required
                type="email"
                name="email"
                autoComplete="username"
              />
            </label>
            <SecretField
              label="Password"
              name="password"
              autoComplete="current-password"
            />
            <SecretField
              label="Access key"
              name="accessKey"
              autoComplete="off"
              maxLength={256}
              spellCheck={false}
            />
            <button className="button" disabled={working}>
              Sign in
            </button>
          </form>
        </section>
      ) : (
        <>
          <div className="row between">
            <div>
              <h1>HR workspace</h1>
            </div>
            <button
              className="secondary"
              disabled={working}
              onClick={() =>
                run(async () => {
                  await request("logout", form({ hr: "1" }));
                  setRows(null);
                  setView(initialView);
                  setInv(null);
                  setCreate(false);
                })
              }
            >
              Sign out
            </button>
          </div>
          {create ? (
            <section className="panel hr-form">
              <button className="textbtn" onClick={() => setCreate(false)}>
                Back to roster
              </button>
              <h2>Add intern</h2>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const data = new FormData(e.currentTarget);
                  void run(async () => {
                    await request("add-intern", data);
                    await list(); setCreate(false); setView(initialView);
                    setNotice("Intern added to the roster.");
                  });
                }}
              >
                <div className="twocol">
                  <label>
                    Intern name
                    <input name="name" required />
                  </label>
                  <label>
                    Registered email
                    <input name="email" type="email" required />
                  </label>
                </div>
                <label>
                  Internship role
                  <input name="role" required />
                </label>
                <div className="twocol">
                  <label>
                    Start date
                    <input type="date" name="starts" required />
                  </label>
                  <label>
                    End date
                    <input type="date" name="ends" required />
                  </label>
                </div>
                <fieldset>
                  <legend>Required uploads for every intern</legend>
                  <ul>
                    {standardDocuments.map((doc) => (
                      <li key={doc.id}>{doc.label}</li>
                    ))}
                  </ul>
                </fieldset>
                <button disabled={working} className="button">
                  Add intern
                </button>
              </form>
            </section>
          ) : inv ? (
            <>
              <button
                className="textbtn"
                onClick={() =>
                  run(async () => {
                    const records = await list();
                    const current = records.find((r) => r.id === inv.id);
                    if (current && rosterGroup(current) !== view.group)
                      setView({ ...view, group: rosterGroup(current), search: "", page: 1 });
                    setInv(null);
                  })
                }
              >
                {received ? "Back to documents received" : "Back to roster"}
              </button>
              <div className={received ? "hr-review" : "hr-grid"}>
                <section className="panel">
                  <span className="badge">{statuses[inv.status]}</span>
                  <h2>{inv.name}</h2>
                  <p>
                    {inv.role} · {inv.email}
                  </p>
                  <small>
                    {statusDate(inv.starts)} – {statusDate(inv.ends)}
                  </small>
                  <h3 className="spaced">Application details</h3>
                  <dl className="review-list">
                    {Object.entries({
                      ...profileValues(inv),
                      ...(inv.reference ? { "Submission reference": inv.reference } : {}),
                      ...(inv.draft.address
                        ? { Address: inv.draft.address }
                        : {}),
                      ...(inv.draft.course ? { Course: inv.draft.course } : {}),
                      ...(inv.draft.year
                        ? { "Graduation year": inv.draft.year }
                        : {}),
                    }).map(([k, v]) => (
                      <div key={k}>
                        <dt>{k}</dt>
                        <dd>{v || "Pending"}</dd>
                      </div>
                    ))}
                  </dl>
                  {received && <>
                  <h3 className="spaced">Intern-signed offer</h3>
                  <div className="proof">
                    {signedOffer ? (
                      <>
                        <a href={fileUrl(signedOffer.id, true)} target="_blank" rel="noreferrer">
                          <FileText size={15} />
                          {signedOffer.name}
                        </a>
                        <iframe title="Intern-signed offer preview" src={fileUrl(signedOffer.id, true)} />
                      </>
                    ) : <small>Awaiting upload</small>}
                  </div>
                  {reviewDocuments
                    .filter((r) => permissions.includes("review") && r.id !== "signed")
                    .map((r) => {
                      const f = inv.files.find((f) => f.slot === r.id);
                      return (
                        <p key={r.id}>
                          {r.label} ·{" "}
                          {f ? (
                            <a
                              href={fileUrl(f.id, true)}
                              target="_blank"
                              rel="noreferrer"
                            >
                              {f.name}
                            </a>
                          ) : (
                            "Awaiting upload"
                          )}
                        </p>
                      );
                    })}
                  </>}
                  {inv.status === "submitted" && permissions.includes("review") && (
                    <>
                      <hr />
                      <h3>Request a correction</h3>
                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          const d = new FormData(e.currentTarget);
                          void run(() => update("correct", d));
                        }}
                      >
                        <label>
                          Document
                          <select aria-label="Document" name="slot">
                            {reviewDocuments.map((r) => (
                              <option key={r.id} value={r.id}>
                                {r.label}
                              </option>
                            ))}
                          </select>
                        </label>
                        <label>
                          What needs to change?
                          <textarea name="message" required maxLength={800} />
                        </label>
                        <button disabled={working} className="secondary">
                          Request correction
                        </button>
                      </form>
                    </>
                  )}
                  {inv.status === "submitted" && permissions.includes("issue") && (
                    <>
                      <hr />
                      <h3>Issue final offer</h3>
                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          const d = new FormData(e.currentTarget);
                          if (!signedOffer) return;
                          d.set("reviewed", signedOffer.id);
                          void run(() => update("issue", d));
                        }}
                      >
                        <label className="check">
                          <input
                            type="checkbox"
                            required
                            name="approved"
                            value="yes"
                          />
                          I reviewed the submitted offer and authorize the HR
                          countersignature and stamp.
                        </label>
                        <button disabled={working || !signedOffer} className="button">
                          {working ? "Processing…" : "Countersign and issue"}
                        </button>
                      </form>
                    </>
                  )}
                  {inv.correction && (
                    <div className="notice">
                      <strong>Requested correction</strong>
                      <p>{inv.correction.message}</p>
                    </div>
                  )}
                  {inv.issued_file && (
                    <section aria-labelledby="stamped-offer">
                      <h3 className="spaced" id="stamped-offer">Stamped offer letter</h3>
                      <IssuedOffer key={inv.issued_file} id={inv.issued_file} hr />
                    </section>
                  )}
                  {(inv.status === "correction" ||
                    (inv.status === "issued" && !inv.notified_at)) && (
                    <button
                      disabled={working}
                      className="secondary"
                      onClick={() => run(() => update("notify", form({})))}
                    >
                      Send notification
                    </button>
                  )}
                </section>
              </div>
            </>
          ) : (
            <HrRoster
              permissions={permissions}
              rows={rows}
              view={view}
              setView={setView}
              busy={working}
              run={run}
              refresh={async () => {
                await list();
              }}
              open={open}
              notify={setNotice}
              create={() => {
                
                setCreate(true);
                setError("");
                setNotice("");
              }}
            />
          )}
        </>
      )}
    </main>
  );
}
