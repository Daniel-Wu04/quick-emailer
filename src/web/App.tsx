import {
  ArrowLeft,
  ArrowRight,
  BarChart3,
  CalendarClock,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock3,
  Download,
  FileSpreadsheet,
  Gauge,
  History,
  KeyRound,
  LogOut,
  Mail,
  Menu,
  Pencil,
  Plus,
  Send,
  ShieldCheck,
  UploadCloud,
  UserRound,
  X,
} from 'lucide-react';
import type { Session } from '@supabase/supabase-js';
import { ChangeEvent, DragEvent, SubmitEvent, useEffect, useMemo, useRef, useState } from 'react';
import { saveEmailCampaign } from './emailHistory';
import type { DeliveryResult } from './emailHistory';
import { EmailHistory } from './HistoryScreen';
import { AccessEndedError, ACCESS_ENDED_MESSAGE, apiUrl, responseError } from './api';
import { isSupabaseConfigured, supabase } from './supabase';
import { disconnectGmail, fetchGmailStatus, GMAIL_RETURN_MESSAGES, readGmailReturn, startGmailConnect, type GmailStatus } from './gmailConnection';
import { createSignOff, deleteSignOff, joinSignOff, loadSignOffs, renameSignOff, saveSignOffs, selectSignOff, setSignOffText, SIGN_OFF_LABEL_MAX_LENGTH, SIGN_OFF_MAX_LENGTH, type SavedSignOff, type SignOffStore } from './signOff';

type View = 'dashboard' | 'emails' | 'history' | 'account';
type SendMode = 'now' | 'later';

// Hidden until they really work (D22): "Schedule for later" saves a record but nothing sends it yet, and the
// Dashboard and Email history screens ask for addresses the Worker does not have yet.
const SHOW_SCHEDULING: boolean = false;
const SHOW_HISTORY_SCREENS: boolean = false;

// How a trip to Google ended, when this page load is the return from it.
const gmailReturn = readGmailReturn();
// Shown while the person is at Google in another tab; replaced once the connection is seen.
const GMAIL_WAITING_MESSAGE = 'Finish at Google in the new tab, then come back here.';
type Recipient = Record<string, string>;

// The Worker said this account is not on the list: sign out, and say why on the sign-in page.
// Only this browser is signed out, here and in logout: the planner uses the same account and must stay signed in.
function signOutForLostAccess(setNotice: (notice: string) => void) {
  setNotice(ACCESS_ENDED_MESSAGE);
  void supabase?.auth.signOut({ scope: 'local' });
}

type CampaignRecord = {
  id: string;
  subject: string;
  recipients: number;
  status: 'Sent' | 'Partially sent' | 'Failed' | 'Scheduled';
  date: string;
};

type CampaignApiRecord = {
  id: string;
  subject_template: string;
  status: 'draft' | 'scheduled' | 'sending' | 'completed' | 'completed_with_errors' | 'cancelled' | 'failed';
  scheduled_at: string | null;
  total_count: number;
  sent_count: number;
  created_at: string;
  completed_at: string | null;
};

const steps = ['Template', 'Upload', 'Write', 'Preview', 'Send'];
// The largest recipient file the page reads, as the upload step says.
const MAX_CSV_BYTES = 5 * 1024 * 1024;
const emailPattern = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const templatePattern = /{\s*([a-zA-Z_]\w*)\s*}/g;
async function retrieveEmailHistory(accessToken: string): Promise<CampaignRecord[]> {
  const response = await fetch(apiUrl('/email-history/campaigns?limit=100'), {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!response.ok) {
    throw await responseError(response, 'Could not load email history.');
  }

  const body = await response.json() as { items: CampaignApiRecord[] };
  return body.items
    .filter((item) => !['draft', 'sending', 'cancelled'].includes(item.status))
    .map((item) => ({
      id: item.id,
      subject: item.subject_template,
      recipients: item.status === 'scheduled' ? item.total_count : item.sent_count,
      status: item.status === 'scheduled'
        ? 'Scheduled'
        : item.status === 'completed_with_errors'
          ? 'Partially sent'
          : item.status === 'failed'
            ? 'Failed'
            : 'Sent',
      date: new Date(
        item.scheduled_at || item.completed_at || item.created_at,
      ).toLocaleString(),
    }));
}

const sampleRecipients: Recipient[] = [
  {
    email: 'daniel@example.com',
    name: 'Daniel',
    company: 'Northstar Studio',
    time: '9:00 AM',
  },
  {
    email: 'kylie@example.com',
    name: 'Kylie',
    company: 'Juniper Labs',
    time: '9:30 AM',
  },
  {
    email: 'chris@example.com',
    name: 'Chris',
    company: 'Field Notes Co.',
    time: '10:00 AM',
  },
];

function parseCsvLine(line: string) {
  const values: string[] = [];
  let current = '';
  let quoted = false;

  for (let index = 0; index < line.length; index += 1) {
    const character = line[index];
    if (character === '"') {
      if (quoted && line[index + 1] === '"') {
        current += '"';
        index += 1;
      } else {
        quoted = !quoted;
      }
    } else if (character === ',' && !quoted) {
      values.push(current.trim());
      current = '';
    } else {
      current += character;
    }
  }
  values.push(current.trim());
  return values;
}

function parseCsv(text: string): Recipient[] {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean);
  if (lines.length < 2) return [];
  const headers = parseCsvLine(lines[0]).map((header) =>
    header.trim().replace(/\s+/g, '_').replace(/[^a-zA-Z0-9_]/g, ''),
  );
  return lines.slice(1).map((line) => {
    const values = parseCsvLine(line);
    return headers.reduce<Recipient>((row, header, index) => {
      row[header] = values[index] ?? '';
      return row;
    }, {});
  });
}

function renderTemplate(template: string, row: Recipient) {
  return template.replace(templatePattern, (_, key: string) => row[key] ?? `{${key}}`);
}

function Logo() {
  return (
    <div className="brand-mark" aria-hidden="true">
      <Mail size={20} strokeWidth={2.2} />
    </div>
  );
}

function Login({ onDemo, notice }: { onDemo: () => void; notice: string }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  async function signIn(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (loading) return;
    setError('');
    if (!supabase || !isSupabaseConfigured) {
      setError('Add your Supabase URL and publishable key to .env.local first.');
      return;
    }
    if (email.trim() === '' || password === '') {
      setError('Enter your email address and password.');
      return;
    }

    setLoading(true);
    try {
      const { error: signInError } = await supabase.auth.signInWithPassword({ email: email.trim(), password });
      if (signInError) {
        setError(
          signInError.code === 'invalid_credentials'
            ? 'That email and password do not match an account. Quick Emailer is private and not open to new accounts.'
            : signInError.message || 'Unable to sign in.',
        );
      }
    } catch {
      setError('Unable to reach the sign-in service. Try again.');
    } finally {
      setLoading(false);
    }
  }

  return (
    <main className="login-shell">
      <section className="login-story">
        <div className="login-brand"><Logo /><span>Quick Emailer</span></div>
        <div className="story-copy">
          <span className="eyebrow light">PERSONALIZED EMAIL, WITHOUT THE BUSYWORK</span>
          <h1>Turn a simple spreadsheet into a thoughtful email for everyone.</h1>
          <p>Connect Gmail, upload your recipients, write once, and review every message before it leaves your inbox.</p>
        </div>
        <div className="trust-row">
          <ShieldCheck size={20} />
          <span>Uses Gmail’s send-only permission. Your Google password is never shared with this app.</span>
        </div>
      </section>

      <section className="login-panel">
        <div className="login-card">
          <div className="mobile-brand"><Logo /><span>Quick Emailer</span></div>
          <span className="eyebrow">WELCOME</span>
          <h2>Sign in</h2>
          <p className="login-intro">Use the email address and password for your Quick Emailer account. This is a private tool; new accounts are not available.</p>
          <form className="login-form" onSubmit={signIn} noValidate>
            <label>Email<input type="email" name="email" autoComplete="username" value={email} onChange={(event) => setEmail(event.target.value)} /></label>
            <label>Password<input type="password" name="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} /></label>
            <button type="submit" className="primary-button large" disabled={loading}>{loading ? 'Signing in…' : 'Sign in'}</button>
          </form>
          {error && <div className="inline-error">{error}</div>}
          {!error && notice && <div className="inline-error" data-testid="login-notice">{notice}</div>}
          <div className="login-divider"><span>or</span></div>
          <button className="text-button" onClick={onDemo}>Preview with sample data</button>
          <p className="terms">By continuing, you agree to use this tool only for recipients who expect to hear from you.</p>
        </div>
      </section>
    </main>
  );
}

function Sidebar({ view, setView, onLogout, email, status }: { view: View; setView: (view: View) => void; onLogout: () => void; email: string; status: string }) {
  const [open, setOpen] = useState(false);
  const initials = email.slice(0, 2).toUpperCase();
  return (
    <>
      <button className="mobile-menu" onClick={() => setOpen(true)} aria-label="Open navigation"><Menu /></button>
      {open && <button className="sidebar-scrim" onClick={() => setOpen(false)} aria-label="Close navigation" />}
      <aside className={`sidebar ${open ? 'open' : ''}`}>
        <div className="sidebar-brand"><Logo /><span>Quick Emailer</span><button className="sidebar-close" onClick={() => setOpen(false)}><X size={20} /></button></div>
        <nav>
          {SHOW_HISTORY_SCREENS && <button className={view === 'dashboard' ? 'active' : ''} onClick={() => { setView('dashboard'); setOpen(false); }}><Gauge />Dashboard</button>}
          <button className={view === 'emails' ? 'active' : ''} onClick={() => { setView('emails'); setOpen(false); }}><Mail />Emails</button>
          {SHOW_HISTORY_SCREENS && <button className={view === 'history' ? 'active' : ''} onClick={() => { setView('history'); setOpen(false); }}><History />Email history</button>}
          <button className={view === 'account' ? 'active' : ''} onClick={() => { setView('account'); setOpen(false); }}><UserRound />Account</button>
        </nav>
        <div className="sidebar-bottom">
          <div className="connected-user"><div className="avatar">{initials}</div><div><strong>{email}</strong><span>{status}</span></div></div>
          <button className="logout-button" onClick={onLogout}><LogOut size={17} /> Sign out</button>
        </div>
      </aside>
    </>
  );
}

function Dashboard({ history, scheduled, loading, error, goToEmails, openHistory }: { history: CampaignRecord[]; scheduled: CampaignRecord[]; loading: boolean; error: string; goToEmails: () => void; openHistory: (campaignId?: string) => void }) {
  return (
    <section className="page-content dashboard-page">
      <header className="page-header">
        <div><span className="eyebrow">OVERVIEW</span><h1>Dashboard</h1><p>Your sending activity will appear here.</p></div>
        <button className="primary-button" onClick={goToEmails}><Plus size={17} /> New email</button>
      </header>
      <div className="stat-grid">
        <article className="stat-card"><span className="stat-icon blue"><Send /></span><div><span>Emails sent</span><strong>{history.reduce((total, item) => total + item.recipients, 0)}</strong></div><small>All time</small></article>
        <article className="stat-card"><span className="stat-icon violet"><CalendarClock /></span><div><span>Scheduled</span><strong>{scheduled.length}</strong></div><small>Upcoming campaigns</small></article>
        <article className="stat-card"><span className="stat-icon green"><CheckCircle2 /></span><div><span>Delivery rate</span><strong>{history.length ? '100%' : '—'}</strong></div><small>Successful API sends</small></article>
      </div>
      <div className="dashboard-grid">
        <article className="panel">
          <div className="panel-heading"><div><h2>Email history</h2><p>Completed sends saved in Supabase.</p></div><BarChart3 /></div>
          {error && <div className="inline-error">{error}</div>}
          {loading ? <div className="empty-state"><span><Mail /></span><strong>Loading email history…</strong></div> : history.length ? <div className="record-list">{history.map((item) => <button className="record-row record-button" key={item.id} onClick={() => openHistory(item.id)}><span className="record-icon"><Mail /></span><span className="record-copy"><strong>{item.subject}</strong><span>{item.recipients} recipients · {item.date}</span></span><b className="status sent">{item.status}</b></button>)}<button className="text-button history-link" onClick={() => openHistory()}>View all email history</button></div> : <EmptyState icon={<Mail />} title="No emails sent yet" detail="Your completed campaigns will appear here." action="Create an email" onAction={goToEmails} />}
        </article>
        <article className="panel">
          <div className="panel-heading"><div><h2>Scheduled emails</h2><p>Upcoming sends, ready for the scheduling backend.</p></div><Clock3 /></div>
          {scheduled.length ? <div className="record-list">{scheduled.map((item) => <div className="record-row" key={item.id}><span className="record-icon purple"><CalendarClock /></span><div><strong>{item.subject}</strong><span>{item.recipients} recipients · {item.date}</span></div><b className="status scheduled">Scheduled</b></div>)}</div> : <EmptyState icon={<CalendarClock />} title="Nothing scheduled" detail="Scheduled campaigns will appear here." />}
        </article>
      </div>
    </section>
  );
}

function EmptyState({ icon, title, detail, action, onAction }: { icon: React.ReactNode; title: string; detail: string; action?: string; onAction?: () => void }) {
  return <div className="empty-state"><span>{icon}</span><strong>{title}</strong><p>{detail}</p>{action && <button className="secondary-button" onClick={onAction}>{action}</button>}</div>;
}

function Stepper({ current, setStep }: { current: number; setStep: (step: number) => void }) {
  return (
    <ol className="stepper" aria-label="Email creation steps">
      {steps.map((step, index) => (
        <li key={step} className={index === current ? 'current' : index < current ? 'complete' : ''}>
          <button onClick={() => index <= current && setStep(index)} disabled={index > current}>
            <span>{index < current ? <Check size={15} /> : index + 1}</span>
            <b>{step}</b>
          </button>
          {index < steps.length - 1 && <i />}
        </li>
      ))}
    </ol>
  );
}

function EmailWorkspace({ demoMode, accessToken, userId, senderEmail, gmailConnected, fromLabel, gmailMessage, gmailBusy, onConnectGmail, onGmailCheck, onSent, onScheduled }: { demoMode: boolean; accessToken: string | null; userId: string | null; senderEmail: string; gmailConnected: boolean; fromLabel: string; gmailMessage: string; gmailBusy: boolean; onConnectGmail: () => void; onGmailCheck: () => void; onSent: (record: CampaignRecord) => void; onScheduled: (record: CampaignRecord) => void }) {
  const [step, setStep] = useState(0);
  const [recipients, setRecipients] = useState<Recipient[]>([]);
  const [fileName, setFileName] = useState('');
  const [subject, setSubject] = useState('A quick note for {name}');
  const [body, setBody] = useState('Hi {name},\n\nI wanted to reach out with a quick update for the team at {company}.\n\nWould {time} work for a short conversation?');
  const signOffUser = demoMode ? null : userId;
  const [signOffStore, setSignOffStore] = useState<SignOffStore>(() => loadSignOffs(signOffUser));
  const fullBody = joinSignOff(body, signOffStore.items.find((item) => item.id === signOffStore.selectedId)?.text ?? '');
  const [previewIndex, setPreviewIndex] = useState(0);
  const [sendMode, setSendMode] = useState<SendMode>('now');
  const [scheduledAt, setScheduledAt] = useState('');
  const [sending, setSending] = useState(false);
  const [message, setMessage] = useState('');
  const fileInput = useRef<HTMLInputElement>(null);

  const columns = useMemo(() => recipients.length ? Object.keys(recipients[0]) : ['email', 'name', 'company', 'time'], [recipients]);
  const invalidCount = recipients.filter((row) => !emailPattern.test(row.email ?? '')).length;
  const placeholders = useMemo(() => [...new Set([...subject.matchAll(templatePattern), ...fullBody.matchAll(templatePattern)].map((match) => match[1]))], [subject, fullBody]);
  const missing = placeholders.filter((item) => !columns.includes(item));
  const previewRow = recipients[previewIndex] ?? sampleRecipients[0];

  function updateSignOffs(next: SignOffStore) {
    setSignOffStore(next);
    saveSignOffs(signOffUser, next);
  }

  function downloadTemplate() {
    const csv = 'email,name,company,time\nperson@example.com,Jamie,Example Co.,9:00 AM\n';
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
    link.download = 'quick-email-template.csv';
    link.click();
    URL.revokeObjectURL(link.href);
  }

  function chooseFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    // Cleared so choosing the same file again, after fixing it, is noticed.
    event.target.value = '';
    if (file) void loadFile(file);
  }

  // Reads a chosen or dropped file. One that is refused leaves the recipients already loaded as they were.
  async function loadFile(file: File) {
    if (!/\.csv$/i.test(file.name)) {
      setMessage('Choose a file that ends in .csv.');
      return;
    }
    if (file.size > MAX_CSV_BYTES) {
      setMessage('This file is too large. Use a CSV of 5 MB or less.');
      return;
    }
    let text: string;
    try {
      text = await file.text();
    } catch {
      setMessage('This file could not be read. Try choosing it again.');
      return;
    }
    const rows = parseCsv(text);
    setRecipients(rows);
    setFileName(file.name);
    setPreviewIndex(0);
    setMessage(rows.length ? '' : 'This CSV does not contain any recipient rows.');
  }

  function useSampleData() {
    setRecipients(sampleRecipients);
    setFileName('sample-recipients.csv');
    setPreviewIndex(0);
    setMessage('');
  }

  function insertVariable(variable: string) {
    setBody((current) => `${current}{${variable}}`);
  }

  function nextStep() {
    if (step === 1 && (!recipients.length || invalidCount)) {
      setMessage(invalidCount ? `${invalidCount} recipient email${invalidCount === 1 ? ' is' : 's are'} invalid.` : 'Upload a CSV before continuing.');
      return;
    }
    if (step === 2 && (!subject.trim() || !body.trim() || missing.length)) {
      setMessage(missing.length ? `Missing CSV column${missing.length > 1 ? 's' : ''}: ${missing.join(', ')}` : 'Add both a subject and message.');
      return;
    }
    setMessage('');
    setStep((current) => Math.min(4, current + 1));
  }

  async function finishCampaign() {
    if (sendMode === 'later') {
      if (!scheduledAt) { setMessage('Choose a date and time.'); return; }
      setSending(true);
      try {
        const scheduledDate = new Date(scheduledAt);
        const deliveries: DeliveryResult[] = recipients.map((recipient) => ({
          recipient,
          renderedSubject: renderTemplate(subject, recipient),
          renderedBody: renderTemplate(fullBody, recipient),
          status: 'queued',
        }));
        const id = demoMode
          ? crypto.randomUUID()
          : await saveEmailCampaign({
              userId: userId!,
              senderEmail,
              subjectTemplate: subject,
              bodyTemplate: fullBody,
              status: 'scheduled',
              scheduledAt: scheduledDate.toISOString(),
              deliveries,
            });
        onScheduled({ id, subject, recipients: recipients.length, status: 'Scheduled', date: scheduledDate.toLocaleString() });
        setMessage('Scheduled email saved to your dashboard.');
      } catch (caught) {
        setMessage(caught instanceof Error ? caught.message : 'The schedule could not be saved.');
      } finally {
        setSending(false);
      }
      return;
    }

    setSending(true);
    setMessage('');
    const startedAt = new Date().toISOString();
    const deliveries: DeliveryResult[] = [];
    try {
      if (!demoMode) {
        if (!accessToken || !userId || !gmailConnected) {
          throw new Error('Gmail is not connected for this account yet.');
        }
        for (const row of recipients) {
          const renderedSubject = renderTemplate(subject, row);
          const renderedBody = renderTemplate(fullBody, row);
          const response = await fetch(apiUrl('/gmail/messages'), {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              to: row.email,
              subject: renderedSubject,
              body: renderedBody,
            }),
          });
          if (!response.ok) {
            const detail = await response.json().catch(() => null) as
              | { detail?: string }
              | null;
            deliveries.push({
              recipient: row,
              renderedSubject,
              renderedBody,
              status: 'failed',
              errorMessage: detail?.detail || `Gmail could not send to ${row.email}.`,
            });
            continue;
          }
          const result = await response.json() as { id: string };
          deliveries.push({
            recipient: row,
            renderedSubject,
            renderedBody,
            status: 'sent',
            gmailMessageId: result.id,
            sentAt: new Date().toISOString(),
          });
        }
        onGmailCheck();
      } else {
        await new Promise((resolve) => window.setTimeout(resolve, 650));
        deliveries.push(...recipients.map((recipient) => ({
          recipient,
          renderedSubject: renderTemplate(subject, recipient),
          renderedBody: renderTemplate(fullBody, recipient),
          status: 'sent' as const,
          sentAt: new Date().toISOString(),
        })));
      }
      const sentCount = deliveries.filter((item) => item.status === 'sent').length;
      const failedCount = deliveries.length - sentCount;
      const completedAt = new Date().toISOString();
      const campaignStatus = failedCount
        ? sentCount ? 'completed_with_errors' : 'failed'
        : 'completed';
      const id = demoMode
        ? crypto.randomUUID()
        : await saveEmailCampaign({
            userId: userId!,
            senderEmail,
            subjectTemplate: subject,
            bodyTemplate: fullBody,
            status: campaignStatus,
            deliveries,
            startedAt,
            completedAt,
          });
      const displayStatus = failedCount
        ? sentCount ? 'Partially sent' : 'Failed'
        : 'Sent';
      onSent({ id, subject, recipients: sentCount, status: displayStatus, date: new Date(completedAt).toLocaleString() });
      setMessage(
        demoMode
          ? 'Demo complete. No real emails were sent.'
          : failedCount
            ? `Sent ${sentCount}; ${failedCount} failed. Results were saved to email history.`
            : `Successfully sent and saved ${sentCount} email${sentCount === 1 ? '' : 's'}.`,
      );
    } catch (caught) {
      const detail = caught instanceof Error ? caught.message : 'The send could not be completed.';
      const sentCount = deliveries.filter((item) => item.status === 'sent').length;
      setMessage(sentCount ? `${sentCount} email${sentCount === 1 ? '' : 's'} sent, but history could not be saved: ${detail}` : detail);
    } finally {
      setSending(false);
    }
  }

  return (
    <section className="page-content email-page">
      <header className="page-header compact"><div><span className="eyebrow">NEW CAMPAIGN</span><h1>Create an email</h1><p>Follow the steps to personalize and send safely.</p></div><span className="draft-badge">Draft saved locally</span></header>
      <Stepper current={step} setStep={setStep} />
      <div className="workspace-panel">
        {step === 0 && <TemplateStep downloadTemplate={downloadTemplate} />}
        {step === 1 && <UploadStep recipients={recipients} fileName={fileName} invalidCount={invalidCount} onBrowse={() => fileInput.current?.click()} onDropFile={(file) => void loadFile(file)} useSampleData={useSampleData} />}
        {step === 2 && <WriteStep subject={subject} setSubject={setSubject} body={body} setBody={setBody} previewBody={fullBody} signOffPicker={<SignOffPicker store={signOffStore} onChange={updateSignOffs} />} columns={columns} missing={missing} insertVariable={insertVariable} previewRow={previewRow} />}
        {step === 3 && <PreviewStep recipients={recipients} previewIndex={previewIndex} setPreviewIndex={setPreviewIndex} subject={subject} body={fullBody} />}
        {step === 4 && <SendStep recipients={recipients} subject={subject} sendMode={sendMode} setSendMode={setSendMode} scheduledAt={scheduledAt} setScheduledAt={setScheduledAt} demoMode={demoMode} fromLabel={fromLabel} needsGmail={!demoMode && !gmailConnected} gmailMessage={gmailMessage} gmailBusy={gmailBusy} onConnectGmail={onConnectGmail} />}
        <input ref={fileInput} hidden type="file" accept=".csv,text/csv" onChange={chooseFile} />
        {message && <div className={message.includes('Successfully') || message.includes('saved') || message.includes('complete') ? 'result-message success' : 'result-message'}>{message}</div>}
        <footer className="workspace-footer">
          <button className="secondary-button" onClick={() => setStep((current) => Math.max(0, current - 1))} disabled={step === 0}><ArrowLeft size={17} /> Back</button>
          {step < 4 ? <button className="primary-button" onClick={nextStep}>{step === 0 ? 'Start with this template' : 'Continue'} <ArrowRight size={17} /></button> : <button className="primary-button" onClick={finishCampaign} disabled={sending || (sendMode === 'now' && !gmailConnected)}>{sending ? 'Sending…' : sendMode === 'later' ? 'Schedule email' : `Send ${recipients.length} email${recipients.length === 1 ? '' : 's'}`} <Send size={17} /></button>}
        </footer>
      </div>
    </section>
  );
}

function TemplateStep({ downloadTemplate }: { downloadTemplate: () => void }) {
  return <div className="step-layout"><div className="step-copy"><span className="step-kicker">STEP 1 OF 5</span><h2>Start with the right columns</h2><p>Download the template, add one recipient per row, and keep the first row as your column names.</p><div className="tip-card"><strong>Required column</strong><code>email</code><span>Add any custom fields you want, such as name, company, or appointment time.</span></div></div><div className="template-card"><div className="sheet-art"><FileSpreadsheet size={32} /><div><strong>quick-email-template.csv</strong><span>email · name · company · time</span></div></div><div className="sample-table"><div><b>email</b><b>name</b><b>company</b></div><div><span>daniel@…</span><span>Daniel</span><span>Northstar</span></div><div><span>kylie@…</span><span>Kylie</span><span>Juniper</span></div></div><button className="secondary-button full" onClick={downloadTemplate}><Download size={17} /> Download CSV template</button></div></div>;
}

function UploadStep({ recipients, fileName, invalidCount, onBrowse, onDropFile, useSampleData }: { recipients: Recipient[]; fileName: string; invalidCount: number; onBrowse: () => void; onDropFile: (file: File) => void; useSampleData: () => void }) {
  // The whole step takes a dropped file: one let go beside the box would otherwise open in the tab and lose the draft.
  function dropFile(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    const file = event.dataTransfer.files[0];
    if (file) onDropFile(file);
  }

  return <div className="single-step" onDragOver={(event) => event.preventDefault()} onDrop={dropFile}><span className="step-kicker">STEP 2 OF 5</span><h2>Upload your recipients</h2><p>Choose the completed CSV. We’ll validate email addresses before you continue.</p><button className={`upload-zone ${recipients.length ? 'loaded' : ''}`} onClick={onBrowse}>{recipients.length ? <><span className="upload-icon success"><CheckCircle2 /></span><strong>{fileName}</strong><span>{recipients.length} recipients · {invalidCount ? `${invalidCount} need attention` : 'All email addresses look good'}</span><small>Click to replace this file</small></> : <><span className="upload-icon"><UploadCloud /></span><strong>Drop your CSV here or choose a file</strong><span>CSV up to 5 MB</span></>}</button><button className="text-button" onClick={useSampleData}>Use sample recipients instead</button>{recipients.length > 0 && <div className="recipient-preview"><div><strong>Recipient preview</strong><span>{recipients.length} total rows</span></div>{recipients.slice(0, 3).map((row, index) => <div className="recipient-row" key={`${row.email}-${index}`}><span className="row-avatar">{(row.name || row.email || '?').slice(0, 1).toUpperCase()}</span><div><strong>{row.name || 'Unnamed recipient'}</strong><span>{row.email}</span></div><b className={emailPattern.test(row.email ?? '') ? 'valid' : 'invalid'}>{emailPattern.test(row.email ?? '') ? 'Valid' : 'Check email'}</b></div>)}</div>}</div>;
}

function SignOffEditor({ item, store, onChange, menu, focusTitle }: { item: SavedSignOff; store: SignOffStore; onChange: (next: SignOffStore) => void; menu: React.ReactNode; focusTitle: boolean }) {
  const [title, setTitle] = useState(item.label);
  const [titleError, setTitleError] = useState('');
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const titleInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!focusTitle) return;
    titleInput.current?.focus();
    titleInput.current?.select();
  }, [focusTitle]);

  function rename(value: string) {
    setTitle(value);
    setConfirmingDelete(false);
    const result = renameSignOff(store, item.id, value);
    if (result.ok) {
      setTitleError('');
      onChange(result.store);
    } else {
      setTitleError(result.error);
    }
  }

  function editText(value: string) {
    setConfirmingDelete(false);
    onChange(setSignOffText(store, item.id, value));
  }

  function remove() {
    if (!confirmingDelete) {
      setConfirmingDelete(true);
      return;
    }
    onChange(deleteSignOff(store, item.id));
  }

  return <>
    <div className="signoff-bar">
      <input ref={titleInput} className="signoff-title" aria-label="Sign-off title" title="Click to rename" value={title} maxLength={SIGN_OFF_LABEL_MAX_LENGTH} onChange={(event) => rename(event.target.value)} onBlur={() => { setTitle(item.label); setTitleError(''); }} onKeyDown={(event) => { if (event.key === 'Enter') event.currentTarget.blur(); }} />
      <Pencil className="signoff-pencil" size={14} aria-hidden="true" />
      {menu}
    </div>
    {titleError && <div className="inline-error signoff-error">{titleError}</div>}
    <textarea className="signoff-text" aria-label="Sign-off text" value={item.text} onChange={(event) => editText(event.target.value)} rows={4} maxLength={SIGN_OFF_MAX_LENGTH} placeholder={'Best,\nYour name\nYour title'} />
    <button type="button" className="signoff-delete" onClick={remove} onBlur={() => setConfirmingDelete(false)}>{confirmingDelete ? 'Click again to delete' : 'Delete'}</button>
  </>;
}

function SignOffPicker({ store, onChange }: { store: SignOffStore; onChange: (next: SignOffStore) => void }) {
  const selected = store.items.find((item) => item.id === store.selectedId) ?? null;
  const [notice, setNotice] = useState('');
  const [focusId, setFocusId] = useState<string | null>(null);

  function choose(value: string) {
    setNotice('');
    if (value === 'new') {
      const result = createSignOff(store);
      if (!result.ok) {
        setNotice(result.error);
        return;
      }
      setFocusId(result.store.selectedId);
      onChange(result.store);
      return;
    }
    setFocusId(null);
    onChange(selectSignOff(store, value === 'none' ? null : value));
  }

  function list(className: string) {
    return <select className={className} aria-label="Choose a sign-off" value={selected ? selected.id : 'none'} onChange={(event) => choose(event.target.value)}>
      <option value="none">No sign-off</option>
      {store.items.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
      <option value="new">+ New sign-off…</option>
    </select>;
  }

  return <div className="signoff">
    <span className="field-label">Sign-off</span>
    {selected
      ? <SignOffEditor key={selected.id} item={selected} store={store} onChange={onChange} menu={list('signoff-switch')} focusTitle={focusId === selected.id} />
      : <div className="signoff-bar">{list('signoff-switch signoff-switch-full')}</div>}
    {notice && <div className="inline-error signoff-error">{notice}</div>}
  </div>;
}

function WriteStep({ subject, setSubject, body, setBody, previewBody, signOffPicker, columns, missing, insertVariable, previewRow }: { subject: string; setSubject: (value: string) => void; body: string; setBody: (value: string) => void; previewBody: string; signOffPicker: React.ReactNode; columns: string[]; missing: string[]; insertVariable: (value: string) => void; previewRow: Recipient }) {
  return <div className="composer-grid"><div className="composer-form"><div><span className="step-kicker">STEP 3 OF 5</span><h2>Write once, personalize every email</h2></div><label>Subject<input value={subject} onChange={(event) => setSubject(event.target.value)} placeholder="Email subject" /></label><label>Message<textarea value={body} onChange={(event) => setBody(event.target.value)} rows={12} /></label><div><span className="field-label">Insert a variable</span><div className="variable-list">{columns.filter((column) => column !== 'email').map((column) => <button key={column} onClick={() => insertVariable(column)}>{`{${column}}`}</button>)}</div></div>{signOffPicker}{missing.length > 0 && <div className="inline-error">Missing columns: {missing.join(', ')}</div>}</div><div className="live-preview"><div className="preview-label"><span>LIVE PREVIEW</span><b>Recipient 1</b></div><div className="mail-preview"><div className="mail-meta"><span>To</span><strong>{previewRow.email}</strong><span>Subject</span><strong>{renderTemplate(subject, previewRow)}</strong></div><div className="mail-body">{renderTemplate(previewBody, previewRow)}</div></div></div></div>;
}

function PreviewStep({ recipients, previewIndex, setPreviewIndex, subject, body }: { recipients: Recipient[]; previewIndex: number; setPreviewIndex: (value: number) => void; subject: string; body: string }) {
  const row = recipients[previewIndex] ?? sampleRecipients[0];
  return <div className="preview-step"><div className="preview-toolbar"><div><span className="step-kicker">STEP 4 OF 5</span><h2>Review each message</h2><p>This is exactly what Gmail will send.</p></div><div className="preview-nav"><button onClick={() => setPreviewIndex(Math.max(0, previewIndex - 1))} disabled={previewIndex === 0}><ChevronLeft /></button><span>{previewIndex + 1} of {recipients.length}</span><button onClick={() => setPreviewIndex(Math.min(recipients.length - 1, previewIndex + 1))} disabled={previewIndex >= recipients.length - 1}><ChevronRight /></button></div></div><div className="final-preview"><div className="final-preview-top"><div className="avatar large">{(row.name || row.email).slice(0, 1).toUpperCase()}</div><div><strong>{row.name || row.email}</strong><span>{row.email}</span></div></div><div className="subject-line"><span>Subject</span><strong>{renderTemplate(subject, row)}</strong></div><div className="mail-body roomy">{renderTemplate(body, row)}</div></div><div className="validation-strip"><CheckCircle2 /><div><strong>Ready to send</strong><span>{recipients.length} valid recipients and all variables match your CSV.</span></div></div></div>;
}

function SendStep({ recipients, subject, sendMode, setSendMode, scheduledAt, setScheduledAt, demoMode, fromLabel, needsGmail, gmailMessage, gmailBusy, onConnectGmail }: { recipients: Recipient[]; subject: string; sendMode: SendMode; setSendMode: (mode: SendMode) => void; scheduledAt: string; setScheduledAt: (value: string) => void; demoMode: boolean; fromLabel: string; needsGmail: boolean; gmailMessage: string; gmailBusy: boolean; onConnectGmail: () => void }) {
  return <div className="send-step"><div><span className="step-kicker">STEP 5 OF 5</span><h2>{SHOW_SCHEDULING ? 'Choose when to send' : 'Check and send'}</h2><p>{SHOW_SCHEDULING ? 'Check the summary, then send immediately or schedule for later.' : 'Check the summary, then send.'}</p></div><div className="send-summary"><div><span>From</span><strong data-testid="send-from">{fromLabel}</strong></div><div><span>Recipients</span><strong>{recipients.length}</strong></div><div><span>Subject</span><strong>{subject}</strong></div></div>{needsGmail && <div className="gconn-notice" data-testid="gconn-notice"><div><strong>Gmail is not connected.</strong><span>Connect it once to send from your own address. Your draft stays here.</span>{gmailMessage && <em data-testid="gconn-notice-message">{gmailMessage}</em>}</div><button type="button" className="secondary-button" data-testid="gconn-notice-connect" onClick={onConnectGmail} disabled={gmailBusy}>{gmailBusy ? 'Opening Google…' : 'Connect Gmail'}</button></div>}{SHOW_SCHEDULING && <div className="send-mode-grid"><button className={sendMode === 'now' ? 'selected' : ''} onClick={() => setSendMode('now')}><span><Send /></span><div><strong>Send now</strong><p>Start sending after final confirmation.</p></div><i>{sendMode === 'now' && <Check />}</i></button><button className={sendMode === 'later' ? 'selected' : ''} onClick={() => setSendMode('later')}><span><CalendarClock /></span><div><strong>Schedule for later</strong><p>Choose the date and local time.</p></div><i>{sendMode === 'later' && <Check />}</i></button></div>}{sendMode === 'later' && <label className="schedule-field">Send date and time<input type="datetime-local" value={scheduledAt} onChange={(event) => setScheduledAt(event.target.value)} /></label>}<div className="send-warning"><ShieldCheck /><span>{demoMode ? 'Preview mode is active. No real messages will leave Gmail.' : 'Once Gmail accepts a message it cannot be recalled from this app.'}</span></div></div>;
}

function GmailPanel({ gmail, error, message, busy, onConnect, onDisconnect, onRetry }: { gmail: GmailStatus | null; error: string; message: string; busy: boolean; onConnect: () => void; onDisconnect: () => void; onRetry: () => void }) {
  return (
    <div className="workspace-panel account-panel gconn-panel" data-testid="gconn-panel">
      <h2>Gmail</h2>
      {error !== '' ? (
        <>
          <div className="inline-error" data-testid="gconn-error">Could not check the Gmail connection.</div>
          <button type="button" className="secondary-button" data-testid="gconn-retry" onClick={onRetry}>Try again</button>
        </>
      ) : gmail === null ? (
        <p className="gconn-note" data-testid="gconn-status">Checking the Gmail connection…</p>
      ) : gmail.connected ? (
        <>
          <p data-testid="gconn-status">Connected as <strong>{gmail.email ?? 'your Gmail account'}</strong>.</p>
          <p className="gconn-note">Emails are sent from this address. This app can only send; it cannot read your mail.</p>
          <button type="button" className="secondary-button" data-testid="gconn-disconnect" onClick={onDisconnect} disabled={busy}>{busy ? 'Disconnecting…' : 'Disconnect'}</button>
        </>
      ) : (
        <>
          <p data-testid="gconn-status">Not connected.</p>
          <p className="gconn-note">Connect once to send from your own Gmail address. You approve it on Google’s page; your Google password is never shared with this app.</p>
          <button type="button" className="primary-button" data-testid="gconn-connect" onClick={onConnect} disabled={busy}>{busy ? 'Opening Google…' : 'Connect Gmail'}</button>
        </>
      )}
      {message && <div className="gconn-message" data-testid="gconn-message">{message}</div>}
    </div>
  );
}

function AccountPage({ email, gmailPanel }: { email: string; gmailPanel: React.ReactNode }) {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);

  async function changePassword(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    setError('');
    setDone(false);
    if (!supabase) {
      setError('Add your Supabase URL and publishable key to .env.local first.');
      return;
    }
    if (current === '') {
      setError('Enter your current password.');
      return;
    }
    if (next.length < 8) {
      setError('Use at least 8 characters for the new password.');
      return;
    }
    if (next !== confirm) {
      setError('The two new passwords do not match.');
      return;
    }
    if (next === current) {
      setError('The new password is the same as the current one.');
      return;
    }

    setSaving(true);
    try {
      const { error: checkError } = await supabase.auth.signInWithPassword({ email, password: current });
      if (checkError) {
        setError(
          checkError.code === 'invalid_credentials'
            ? 'The current password is not right.'
            : checkError.message || 'Unable to check the current password.',
        );
        return;
      }
      const { error: updateError } = await supabase.auth.updateUser({ password: next });
      if (updateError) {
        setError(updateError.message || 'The password could not be changed.');
        return;
      }
      setCurrent('');
      setNext('');
      setConfirm('');
      setDone(true);
    } catch {
      setError('Unable to reach the sign-in service. Try again.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="page-content">
      <header className="page-header compact"><div><span className="eyebrow">ACCOUNT</span><h1>Your account</h1><p>Signed in as {email}.</p></div></header>
      {gmailPanel}
      <div className="workspace-panel account-panel">
        <form className="account-form" onSubmit={changePassword} noValidate>
          <h2>Change password</h2>
          <label>Current password<input type="password" name="current-password" autoComplete="current-password" value={current} onChange={(event) => setCurrent(event.target.value)} /></label>
          <label>New password<input type="password" name="new-password" autoComplete="new-password" value={next} onChange={(event) => setNext(event.target.value)} /></label>
          <label>Confirm new password<input type="password" name="confirm-password" autoComplete="new-password" value={confirm} onChange={(event) => setConfirm(event.target.value)} /></label>
          <button type="submit" className="primary-button" disabled={saving}>{saving ? 'Saving…' : 'Change password'}</button>
        </form>
        {error && <div className="inline-error account-message">{error}</div>}
        {done && <div className="result-message success account-message">Password changed.</div>}
      </div>
    </section>
  );
}

export default function App() {
  const [session, setSession] = useState<Session | null>(null);
  const [checking, setChecking] = useState(Boolean(supabase));
  const [demoMode, setDemoMode] = useState(false);
  const [view, setView] = useState<View>(gmailReturn ? 'account' : 'emails');
  const [history, setHistory] = useState<CampaignRecord[]>([]);
  const [scheduled, setScheduled] = useState<CampaignRecord[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState('');
  const [selectedHistoryCampaignId, setSelectedHistoryCampaignId] = useState<string | null>(null);
  const [gmail, setGmail] = useState<GmailStatus | null>(null);
  const [gmailError, setGmailError] = useState('');
  const [gmailMessage, setGmailMessage] = useState(gmailReturn ? GMAIL_RETURN_MESSAGES[gmailReturn] : '');
  const [gmailBusy, setGmailBusy] = useState(false);
  const [gmailCheck, setGmailCheck] = useState(0);
  // Shown on the sign-in page after the Worker said this account is not on the list and the person was signed out.
  const [accessNotice, setAccessNotice] = useState('');

  useEffect(() => {
    if (!supabase) {
      return;
    }

    void supabase.auth
      .getSession()
      .then(({ data }) => {
        setSession(data.session);
      })
      .catch(() => {
        setSession(null);
      })
      .finally(() => {
        setChecking(false);
      });

    const { data: listener } = supabase.auth.onAuthStateChange((_event, nextSession) => {
      setSession(nextSession);
      setChecking(false);
      if (nextSession === null) {
        // Signed out, however it happened: forget what was shown for the person who was signed in.
        setView('emails');
        setHistory([]);
        setScheduled([]);
        setHistoryError('');
        setGmail(null);
        setGmailError('');
        setGmailMessage('');
      }
    });

    return () => listener.subscription.unsubscribe();
  }, []);

  useEffect(() => {
    if (!SHOW_HISTORY_SCREENS || !session?.access_token || demoMode) return;
    let active = true;
    void retrieveEmailHistory(session.access_token)
      .then((records) => {
        if (!active) return;
        setHistoryError('');
        setHistory(records.filter((record) => record.status !== 'Scheduled'));
        setScheduled(records.filter((record) => record.status === 'Scheduled'));
      })
      .catch((error: unknown) => {
        if (active) setHistoryError(error instanceof Error ? error.message : 'Could not load email history.');
      })
      .finally(() => {
        if (active) setHistoryLoading(false);
      });
    return () => { active = false; };
  }, [session?.access_token, demoMode]);

  useEffect(() => {
    if (!session?.access_token || demoMode) return;
    let active = true;
    void fetchGmailStatus(session.access_token)
      .then((status) => {
        if (!active) return;
        setGmail(status);
        setGmailError('');
        setAccessNotice('');
        if (status.connected) setGmailMessage((current) => (current === GMAIL_WAITING_MESSAGE ? GMAIL_RETURN_MESSAGES.connected : current));
      })
      .catch((error: unknown) => {
        if (!active) return;
        if (error instanceof AccessEndedError) signOutForLostAccess(setAccessNotice);
        else setGmailError('Could not check the Gmail connection.');
      });
    return () => { active = false; };
  }, [session?.access_token, demoMode, gmailCheck]);

  // The trip to Google happens in another tab, so look again whenever this tab is used again.
  useEffect(() => {
    const recheck = () => setGmailCheck((count) => count + 1);
    window.addEventListener('focus', recheck);
    return () => window.removeEventListener('focus', recheck);
  }, []);

  async function logout() {
    if (!demoMode && supabase) await supabase.auth.signOut({ scope: 'local' });
    setSession(null);
    setDemoMode(false);
    setView('emails');
    setHistory([]);
    setScheduled([]);
    setHistoryError('');
    setGmail(null);
    setGmailError('');
    setGmailMessage('');
  }

  async function connectGmail() {
    if (!session?.access_token || gmailBusy) return;
    setGmailBusy(true);
    setGmailMessage('');
    try {
      const inNewTab = await startGmailConnect(session.access_token);
      if (inNewTab) setGmailMessage(GMAIL_WAITING_MESSAGE);
    } catch (error) {
      if (error instanceof AccessEndedError) signOutForLostAccess(setAccessNotice);
      else setGmailMessage(error instanceof Error ? error.message : 'Could not start connecting Gmail.');
    } finally {
      setGmailBusy(false);
    }
  }

  async function disconnectGmailNow() {
    if (!session?.access_token || gmailBusy) return;
    setGmailBusy(true);
    setGmailMessage('');
    try {
      const { revoked } = await disconnectGmail(session.access_token);
      setGmail({ connected: false, email: null });
      setGmailMessage(revoked
        ? 'Gmail disconnected.'
        : 'Disconnected here. Google could not be told, so also remove Quick Emailer at myaccount.google.com/permissions.');
    } catch (error) {
      if (error instanceof AccessEndedError) signOutForLostAccess(setAccessNotice);
      else setGmailMessage(error instanceof Error ? error.message : 'Could not disconnect Gmail.');
    } finally {
      setGmailBusy(false);
    }
  }

  if (checking) return <div className="loading-screen"><Logo /><span>Checking sign-in…</span></div>;
  if (!session && !demoMode) return <Login notice={accessNotice} onDemo={() => { setAccessNotice(''); setDemoMode(true); setView('emails'); }} />;

  const accountEmail = demoMode
    ? 'demo@example.com'
    : session?.user.email || 'Your account';
  // What is saved as the sender in the history: the connected Gmail address once there is one.
  const senderEmail = !demoMode && gmail?.connected && gmail.email ? gmail.email : accountEmail;
  const fromLabel = demoMode
    ? 'Demo Gmail account'
    : gmail === null
      ? 'Checking…'
      : gmail.connected
        ? gmail.email ?? 'Your Gmail account'
        : 'Not connected';
  const gmailConnected = demoMode || gmail?.connected === true;

  function openHistory(campaignId?: string) {
    setSelectedHistoryCampaignId(campaignId ?? null);
    setView('history');
  }

  return (
    <div className="app-shell">
      <Sidebar view={view} setView={setView} onLogout={logout} email={accountEmail} status={demoMode ? 'Demo mode' : 'Signed in'} />
      <main className="app-main">
        {view === 'dashboard' && <Dashboard history={history} scheduled={scheduled} loading={historyLoading} error={historyError} goToEmails={() => setView('emails')} openHistory={openHistory} />}
        {view === 'history' && session?.access_token && <EmailHistory accessToken={session.access_token} initialCampaignId={selectedHistoryCampaignId} />}
        {view === 'history' && demoMode && <section className="page-content"><EmptyState icon={<Mail />} title="History is unavailable in demo mode" detail="Sign in to save and retrieve recipient delivery records." /></section>}
        {view === 'account' && !demoMode && session?.user.email && <AccountPage email={session.user.email} gmailPanel={<GmailPanel gmail={gmail} error={gmailError} message={gmailMessage} busy={gmailBusy} onConnect={() => void connectGmail()} onDisconnect={() => void disconnectGmailNow()} onRetry={() => setGmailCheck((count) => count + 1)} />} />}
        {view === 'account' && demoMode && <section className="page-content"><EmptyState icon={<KeyRound />} title="Account is unavailable in demo mode" detail="Sign in to change your password." /></section>}
        {view === 'emails' && <EmailWorkspace key={demoMode ? 'demo' : session?.user.id ?? 'none'} demoMode={demoMode} accessToken={session?.access_token || null} userId={session?.user.id || null} senderEmail={senderEmail} gmailConnected={gmailConnected} fromLabel={fromLabel} gmailMessage={gmailMessage} gmailBusy={gmailBusy} onConnectGmail={() => void connectGmail()} onGmailCheck={() => setGmailCheck((count) => count + 1)} onSent={(record) => setHistory((items) => [record, ...items])} onScheduled={(record) => setScheduled((items) => [record, ...items])} />}
      </main>
    </div>
  );
}
