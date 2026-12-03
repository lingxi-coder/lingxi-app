use super::{group_digits, row, ScreenView};
use crate::bottom_pane::view::ViewWake;
use crate::resume::ResumeRow;
use crate::session::{UsageAccounts, WeekReading};
use lingxi_core::host::provider_accounts::AccountAuthKind;
use lingxi_core::host::{CostSnapshot, OrchestratorHandle};
use ratatui::text::Line;
use std::cell::{OnceCell, RefCell};
use std::future::Future;
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::oneshot::{self, error::TryRecvError, Receiver};
use tokio_util::sync::{CancellationToken, DropGuard};
use tui_core::session_usage::{
    AccountSelection, Context, RecentRoute, SessionUsage, UsageRevision,
};

struct Summary {
    report: SessionUsage,
    cost: CostSnapshot,
    title: Option<String>,
}

enum SummaryUpdate {
    Tokens { input: u64, output: u64 },
    Complete(Result<Box<Summary>, &'static str>),
}

const SUMMARY_UNAVAILABLE: &str = "Session usage unavailable. Run /usage again.";

struct PendingSummary {
    updates: mpsc::Receiver<SummaryUpdate>,
    buffered: RefCell<Option<SummaryUpdate>>,
    first_wait: OnceCell<Instant>,
    _cancel: DropGuard,
}

struct SummarySender {
    updates: mpsc::Sender<SummaryUpdate>,
    cancel: CancellationToken,
}

impl SummarySender {
    fn channel() -> (Self, PendingSummary) {
        let (updates, receiver) = mpsc::channel();
        let cancel = CancellationToken::new();
        (
            Self {
                updates,
                cancel: cancel.clone(),
            },
            PendingSummary {
                updates: receiver,
                buffered: RefCell::default(),
                first_wait: OnceCell::new(),
                _cancel: cancel.drop_guard(),
            },
        )
    }

    fn tokens(&self, cost: &CostSnapshot) {
        let _ = self.updates.send(SummaryUpdate::Tokens {
            input: tui_core::session_usage::inclusive_input(cost),
            output: cost.output_tokens,
        });
    }

    fn finish(&self, result: Result<Summary, &'static str>) -> bool {
        self.updates
            .send(SummaryUpdate::Complete(result.map(Box::new)))
            .is_ok()
    }
}

impl PendingSummary {
    fn wait_slice(&self, now: Instant) -> Option<Duration> {
        let elapsed = now.saturating_duration_since(*self.first_wait.get_or_init(|| now));
        let left = Duration::from_millis(32).saturating_sub(elapsed);
        (!left.is_zero()).then(|| left.min(Duration::from_millis(4)))
    }

    // A fast complete report supersedes its token preview before the next paint.
    fn latest(&mut self) -> Option<SummaryUpdate> {
        let mut latest = self.buffered.get_mut().take();
        while !matches!(latest, Some(SummaryUpdate::Complete(_))) {
            match self.updates.try_recv() {
                Ok(update) => latest = Some(update),
                Err(mpsc::TryRecvError::Empty) => break,
                Err(mpsc::TryRecvError::Disconnected) => {
                    latest = Some(SummaryUpdate::Complete(Err(SUMMARY_UNAVAILABLE)));
                }
            }
        }
        latest
    }
}

impl ViewWake for PendingSummary {
    fn wait(&self, timeout: Duration) {
        let mut buffered = self.buffered.borrow_mut();
        if buffered.is_none() {
            *buffered = match self.updates.recv_timeout(timeout) {
                Ok(update) => Some(update),
                Err(mpsc::RecvTimeoutError::Timeout) => None,
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    Some(SummaryUpdate::Complete(Err(SUMMARY_UNAVAILABLE)))
                }
            };
        }
    }
}

type Read<T> = Receiver<Result<T, &'static str>>;
type ContextLoader = Box<dyn FnOnce(UsageRevision) -> Read<Context>>;
type WeekLoader = Box<dyn Fn(AccountSelection) -> Receiver<WeekReading>>;

pub(super) struct UsageState {
    summary: Option<PendingSummary>,
    version: String,
    model: String,
    context_revision: Option<UsageRevision>,
    load_context: Option<ContextLoader>,
    context: Option<Read<Context>>,
    load_week: Option<WeekLoader>,
    account: Option<AccountSelection>,
    week: Option<Receiver<WeekReading>>,
    reset: Option<SystemTime>,
    retry_week: bool,
}

// The render loop runs on a blocking thread of the host runtime. Account file reads and
// request-side formatting can block too, so drive them on a separate blocking worker.
fn background_read<T: Send + 'static>(
    read: impl Future<Output = T> + Send + 'static,
) -> Receiver<T> {
    let (mut sender, receiver) = oneshot::channel();
    run_background(async move {
        tokio::select! {
            biased;
            _ = sender.closed() => {}
            value = read => { let _ = sender.send(value); }
        }
    });
    receiver
}

fn run_background(work: impl Future<Output = ()> + Send + 'static) {
    if let Ok(runtime) = tokio::runtime::Handle::try_current() {
        let driver = runtime.clone();
        runtime.spawn_blocking(move || driver.block_on(work));
    } else {
        // A synchronous embedder can also open the view without a Tokio runtime.
        let _ = std::thread::Builder::new()
            .name("session-usage".into())
            .spawn(move || {
                if let Ok(runtime) = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                {
                    runtime.block_on(work);
                }
            });
    }
}

fn completed<T>(slot: &mut Option<Receiver<T>>) -> Option<Result<T, TryRecvError>> {
    let result = slot.as_mut()?.try_recv();
    if matches!(result, Err(TryRecvError::Empty)) {
        return None;
    }
    *slot = None;
    Some(result)
}

impl ScreenView {
    pub(crate) fn open_session_usage(
        handle: Arc<dyn OrchestratorHandle>,
        accounts: Option<Arc<UsageAccounts>>,
        route: Option<RecentRoute>,
        rows: Arc<[ResumeRow]>,
        version: String,
    ) -> Self {
        let context_handle = handle.clone();
        let context_accounts = accounts.clone();
        let load_context: ContextLoader = Box::new(move |revision| {
            background_read(async move {
                tui_core::session_usage::read_context(
                    context_handle.as_ref(),
                    context_accounts.as_ref().map(|a| &a.live),
                    &revision,
                )
                .await
            })
        });
        let load_week = accounts
            .clone()
            .map(|a| Box::new(move |account| (a.week)(account)) as WeekLoader);
        let (send, summary) = SummarySender::channel();
        run_background(async move {
            let read = async {
                let cost = handle.snapshot_cost().await;
                let active_id = match &accounts {
                    Some(source) => source.live.state.lock().await.session_id,
                    None => handle.current_session_id().await,
                };
                if active_id != cost.session_id {
                    return Err("The active session changed. Run /usage again.");
                }
                send.tokens(&cost);
                let directory = accounts.as_ref().and_then(|a| (a.directory)());
                // Observe dismissal after a synchronous directory read before accessing the engine.
                tokio::task::yield_now().await;
                let (report, cost) = SessionUsage::read_from_cost(
                    handle.as_ref(),
                    directory.as_ref(),
                    route.as_ref(),
                    accounts.as_ref().map(|a| &a.live),
                    cost,
                    None,
                )
                .await?;
                let title = uuid::Uuid::parse_str(&report.session_id)
                    .ok()
                    .and_then(|id| rows.iter().find(|r| r.uuid == id))
                    .map(|r| r.title.clone());
                Ok(Summary {
                    report,
                    cost,
                    title,
                })
            };
            tokio::select! {
                biased;
                _ = send.cancel.cancelled() => {}
                result = read => { send.finish(result); }
            }
        });
        Self::loading_session_usage(summary, version, load_context, load_week)
    }

    fn loading_session_usage(
        summary: PendingSummary,
        version: String,
        load_context: ContextLoader,
        load_week: Option<WeekLoader>,
    ) -> Self {
        let tabs = ["Context", "Usage", "Session info"]
            .into_iter()
            .map(|label| (label.into(), vec![Line::from("Loading session usage…")]))
            .collect();
        let mut view = Self::tabbed("Usage", tabs, 1, "←/→ switch · ↑/↓ scroll · esc to close");
        view.wrap_width.set(Some(80));
        view.session_usage = Some(Box::new(UsageState {
            summary: Some(summary),
            version,
            model: String::new(),
            context_revision: None,
            load_context: Some(load_context),
            context: None,
            load_week,
            account: None,
            week: None,
            reset: None,
            retry_week: false,
        }));
        view
    }

    pub(super) fn load_selected_usage_context(&mut self) {
        if self.active_tab == 0 {
            if let Some(state) = &mut self.session_usage {
                state.start_context();
            }
        }
    }

    pub(super) fn show_usage_error(&mut self, message: &'static str) {
        let width = self.wrap_width.get();
        *self = Self::new("Usage", vec![Line::from(message)], "esc to close");
        self.wrap_width.set(width);
    }

    pub(super) fn poll_session_usage(&mut self, now: SystemTime) -> bool {
        let Some(mut state) = self.session_usage.take() else {
            return false;
        };
        let mut visible_changed = false;
        let update = state.summary.as_mut().and_then(PendingSummary::latest);
        if let Some(SummaryUpdate::Tokens { input, output }) = &update {
            self.tabs[1].1 = Self::session_token_lines(*input, *output);
            visible_changed = self.active_tab == 1;
        }
        if let Some(SummaryUpdate::Complete(result)) = update {
            state.summary = None;
            let summary = match result {
                Ok(summary) => *summary,
                Err(message) => {
                    self.show_usage_error(message);
                    return true;
                }
            };
            let mut report = summary.report;
            state.account = report
                .account
                .as_ref()
                .filter(|a| a.auth_kind == AccountAuthKind::OAuth)
                .cloned();
            state.start_week();
            self.tabs = Self::session_usage_tabs(
                &report,
                &summary.cost,
                summary.title.as_deref(),
                &state.version,
                state.week.is_some(),
            );
            state.context_revision = report.context_revision.take();
            state.model = report.model;
            if self.active_tab == 0 {
                state.start_context();
            }
            visible_changed = true;
        }
        if let Some(result) = completed(&mut state.context) {
            self.tabs[0].1 = match result.unwrap_or(Err("Context window unavailable")) {
                Ok(context) => {
                    if context.capacity > 0 {
                        self.tabs[2].1.push(row(
                            "Context",
                            &format!(
                                "{} / {} tokens",
                                group_digits(context.used),
                                group_digits(context.capacity)
                            ),
                        ));
                    }
                    Self::session_context_lines(&state.model, Some(&context))
                }
                Err(message) => vec![Line::from(message)],
            };
            visible_changed |= self.active_tab == 0 || self.active_tab == 2;
        }
        if let Some(result) = completed(&mut state.week) {
            self.tabs[1].1[1] =
                Line::from(state.week_text(result.unwrap_or(WeekReading::Unavailable)));
            visible_changed |= self.active_tab == 1;
        }
        if state.reset.is_some_and(|reset| reset <= now) {
            state.reset = None;
            state.retry_week = true;
            self.tabs[1].1[1] = Line::from("Weekly limit expired · r to retry");
            visible_changed |= self.active_tab == 1;
        }
        self.session_usage = Some(state);
        if visible_changed {
            let scroll = self.scroll;
            self.rebuild_tab_lines();
            self.scroll = scroll;
        }
        visible_changed
    }

    pub(super) fn retry_week(&mut self) -> bool {
        let Some(state) = &mut self.session_usage else {
            return false;
        };
        if !state.retry_week {
            return false;
        }
        state.start_week();
        self.tabs[1].1[1] = Line::from("Loading weekly limit…");
        self.rebuild_tab_lines();
        true
    }
}

impl UsageState {
    pub(super) fn summary_wake(&self, now: Instant) -> Option<(&dyn ViewWake, Duration)> {
        let summary = self.summary.as_ref()?;
        Some((summary, summary.wait_slice(now)?))
    }

    fn start_context(&mut self) {
        if let Some(revision) = self.context_revision.take() {
            if let Some(load) = self.load_context.take() {
                self.context = Some(load(revision));
            }
        }
    }

    fn start_week(&mut self) {
        self.retry_week = false;
        self.week = self
            .account
            .as_ref()
            .zip(self.load_week.as_ref())
            .map(|(account, load)| load(account.clone()));
    }

    fn week_text(&mut self, reading: WeekReading) -> String {
        let week = match reading {
            WeekReading::Available(week) if (0.0..=100.0).contains(&week.used_percent) => week,
            WeekReading::NeedsAuth => {
                return "Reconnect this account to read its weekly limit.".into()
            }
            _ => {
                self.retry_week = true;
                return "Weekly limit unavailable · r to retry".into();
            }
        };
        self.reset = week
            .resets_at
            .and_then(|ms| UNIX_EPOCH.checked_add(Duration::from_millis(ms.max(0) as u64)));
        let count = (week.used_percent / 5.0).round() as usize;
        let reset = llm_runtime::model::rate_limit::format_reset_time(
            week.resets_at.map(|ms| ms / 1000),
            true,
            true,
        );
        format!(
            "{}{}  {}% used{}",
            "━".repeat(count),
            "─".repeat(20 - count),
            week.used_percent,
            reset.map_or_else(String::new, |time| format!(" · resets {time}"))
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bottom_pane::view::{BottomPaneView, OwnerViewUpdate, ViewOutcome};
    use crossterm::event::{KeyCode, KeyEvent};
    use std::cell::RefCell;
    use std::time::Instant;
    use tui_core::session_usage::Week;

    fn summary() -> Summary {
        let session_id = "11111111-1111-4111-8111-111111111111";
        Summary {
            report: SessionUsage {
                schema: "lingxi.session-usage.v1",
                session_id: session_id.into(),
                cwd: "/work".into(),
                model: "example".into(),
                profile: Some("openai-chatgpt".into()),
                messages: 4,
                turns: Some(2),
                backend: Some("Responses".into()),
                input: 1500,
                output: 100,
                cache_read: 1000,
                cache_write: 5,
                reasoning: 10,
                calls: 2,
                api_seconds: 1.2,
                cost_usd: 0.3,
                incomplete_pricing: false,
                context: None,
                context_revision: Some(UsageRevision {
                    session_id: session_id.into(),
                    model: "example".into(),
                    profile: None,
                    content_revision: "fixture-revision".into(),
                }),
                account: Some(AccountSelection {
                    id: "account".into(),
                    generation: 2,
                    scope: "test".into(),
                    name: "Work".into(),
                    auth_kind: AccountAuthKind::OAuth,
                }),
            },
            cost: CostSnapshot::default(),
            title: Some("Example title".into()),
        }
    }

    fn key(view: &mut ScreenView, code: KeyCode) {
        assert!(matches!(
            view.handle_key(KeyEvent::from(code)),
            ViewOutcome::Pending
        ));
    }

    #[tokio::test]
    async fn usage_background_read_releases_pending_work_when_view_closes() {
        let (started, running) = oneshot::channel();
        let (keep_read_alive, wait) = oneshot::channel::<()>();
        let render_thread = std::thread::current().id();
        let result = background_read(async move {
            started.send(std::thread::current().id()).unwrap();
            let _ = wait.await;
        });
        assert_ne!(running.await.unwrap(), render_thread);
        drop(result);
        let mut keep_read_alive = keep_read_alive;
        tokio::time::timeout(Duration::from_secs(2), keep_read_alive.closed())
            .await
            .unwrap();
    }

    #[test]
    fn usage_summary_wake_prioritizes_input_and_stops_at_the_deadline() {
        use crate::bottom_pane::BottomPane;
        use tui_core::theme::Theme;
        let mut pane = BottomPane::new(Theme::dark());
        let start = Instant::now();
        let normal = Duration::from_millis(50);
        let (send, summary_rx) = SummarySender::channel();
        let (week, week_rx) = oneshot::channel();
        let take_week = RefCell::new(Some(week_rx));
        pane.show_view(Box::new(ScreenView::loading_session_usage(
            summary_rx,
            "1".into(),
            Box::new(|_| unreachable!()),
            Some(Box::new(move |_| take_week.borrow_mut().take().unwrap())),
        )));
        let active = pane.view_stack().active().unwrap();
        assert_eq!(
            active.pending_wake(start).unwrap().1,
            Duration::from_millis(4)
        );
        assert_eq!(
            active
                .pending_wake(start + Duration::from_millis(31))
                .unwrap()
                .1,
            Duration::from_millis(1)
        );
        assert!(active
            .pending_wake(start + Duration::from_millis(32))
            .is_none());
        let mut polls = vec![];
        assert!(pane
            .poll_input(start, normal, |t| {
                polls.push(t);
                Ok(true)
            })
            .unwrap());
        assert_eq!(polls, [Duration::ZERO]);
        assert!(!pane.handle_view_tick(start).1);
        assert!(!pane.active_view_needs_redraw());
        polls.clear();
        assert!(!pane
            .poll_input(start + Duration::from_millis(32), normal, |t| {
                polls.push(t);
                Ok(false)
            })
            .unwrap());
        assert_eq!(polls, [normal]);

        assert!(send.finish(Ok(summary())));
        polls.clear();
        assert!(!pane
            .poll_input(start, normal, |t| {
                polls.push(t);
                Ok(false)
            })
            .unwrap());
        assert_eq!(polls, [Duration::ZERO, Duration::ZERO]);
        assert!(pane.handle_view_tick(start).1);
        assert!(!week.is_closed());
        assert!(pane
            .view_stack()
            .active()
            .unwrap()
            .pending_wake(start)
            .is_none());
        assert!(!pane.handle_view_tick(start).1);
        pane.handle_key(KeyEvent::from(KeyCode::Esc));
        assert!(week.is_closed());
        let (dismissed, pending) = SummarySender::channel();
        pane.show_view(Box::new(ScreenView::loading_session_usage(
            pending,
            "1".into(),
            Box::new(|_| unreachable!()),
            None,
        )));
        pane.handle_key(KeyEvent::from(KeyCode::Esc));
        assert!(dismissed.cancel.is_cancelled());
        polls.clear();
        assert!(!pane
            .poll_input(start, normal, |t| {
                polls.push(t);
                Ok(false)
            })
            .unwrap());
        assert_eq!(polls, [normal]);
    }

    #[test]
    fn usage_summary_week_and_reset_each_redraw_once_without_input() {
        let (send_summary, summary_rx) = SummarySender::channel();
        let (send_week, week_rx) = oneshot::channel();
        let (send_retry, retry_rx) = oneshot::channel();
        let weeks = RefCell::new(vec![retry_rx, week_rx]);
        let mut view = ScreenView::loading_session_usage(
            summary_rx,
            "1.0".into(),
            Box::new(|_| panic!("Context must only load from its tab")),
            Some(Box::new(move |a| {
                assert_eq!(a.name, "Work");
                weeks.borrow_mut().pop().unwrap()
            })),
        );
        assert!(view.body_text().contains("Loading session usage"));
        assert!(!view.needs_redraw());
        assert!(matches!(
            view.handle_tick(Instant::now()),
            ViewOutcome::Pending
        ));
        assert!(send_summary.finish(Ok(summary())));
        assert!(matches!(
            view.handle_tick(Instant::now()),
            ViewOutcome::Updated
        ));
        assert!(
            view.body_text().contains("Weekly limit · Work") && view.body_text().contains("1,500")
        );
        assert!(!view.needs_redraw());
        assert!(matches!(
            view.handle_tick(Instant::now()),
            ViewOutcome::Pending
        ));
        let now = UNIX_EPOCH + Duration::from_secs(1_800_000_000);
        let reset = now + Duration::from_secs(5);
        send_week
            .send(WeekReading::Available(Week {
                used_percent: 42.0,
                resets_at: Some(1_800_000_005_000),
            }))
            .unwrap();
        assert!(view.poll_session_usage(now));
        assert!(view.body_text().contains("42% used"));
        assert!(!view.poll_session_usage(now));
        assert!(view.poll_session_usage(reset));
        assert!(view.body_text().contains("expired") && !view.body_text().contains("42% used"));
        assert!(!view.poll_session_usage(reset));
        key(&mut view, KeyCode::Char('r'));
        assert!(view.body_text().contains("Loading weekly limit"));
        send_retry.send(WeekReading::NeedsAuth).unwrap();
        assert!(view.poll_session_usage(reset));
        assert!(view.body_text().contains("Reconnect") && !view.body_text().contains("retry"));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn usage_shows_the_same_ledger_before_and_after_a_stalled_directory_read() {
        let handle = Arc::new(orchestrator::test_support::MockOrchestratorHandle::new());
        let id = handle.current_session_id().await;
        handle.set_cost_snapshot(CostSnapshot {
            input_tokens: 40,
            cache_read_tokens: 200,
            cache_creation_tokens: 10,
            output_tokens: 83,
            ..CostSnapshot::default()
        });
        let (entered, directory_started) = mpsc::channel();
        let (release, directory_gate) = mpsc::channel();
        let directory_gate = std::sync::Mutex::new(directory_gate);
        let accounts = UsageAccounts {
            live: tui_core::session_usage::LiveSession {
                state: Arc::new(tokio::sync::Mutex::new(lingxi_core::SessionState::empty(
                    id,
                    "example".into(),
                ))),
                cwd: Box::new(|| "/work".into()),
                backend: Box::new(|_| None),
            },
            directory: Arc::new(move || {
                let _ = entered.send(());
                let _ = directory_gate
                    .lock()
                    .unwrap()
                    .recv_timeout(Duration::from_secs(5));
                None
            }),
            week: Box::new(|_| unreachable!()),
        };
        let mut view = ScreenView::open_session_usage(
            handle.clone(),
            Some(Arc::new(accounts)),
            None,
            Arc::default(),
            "1".into(),
        );
        directory_started
            .recv_timeout(Duration::from_secs(3))
            .unwrap();
        let assert_counts = |view: &ScreenView| {
            let body = view.body_text();
            assert!(
                body.lines()
                    .any(|line| line.contains("Input tokens") && line.ends_with("250")),
                "{body}"
            );
            assert!(
                body.lines()
                    .any(|line| line.contains("Output tokens") && line.ends_with("83")),
                "{body}"
            );
        };
        assert!(view.poll_session_usage(SystemTime::now()));
        assert_counts(&view);
        assert!(!view.body_text().contains("Model calls"));
        assert!(!view.poll_session_usage(SystemTime::now()));
        handle.set_cost_snapshot(CostSnapshot {
            input_tokens: 9_999,
            output_tokens: 999,
            ..CostSnapshot::default()
        });
        release.send(()).unwrap();
        let (wake, _) = view.pending_wake(Instant::now()).unwrap();
        wake.wait(Duration::from_secs(3));
        assert!(view.poll_session_usage(SystemTime::now()));
        assert_counts(&view);
        assert!(view.body_text().contains("Model calls"));
        assert!(view.pending_wake(Instant::now()).is_none());
    }

    #[test]
    fn usage_terminal_error_supersedes_buffered_tokens_before_paint() {
        let (send, summary) = SummarySender::channel();
        let mut view = ScreenView::loading_session_usage(
            summary,
            "1".into(),
            Box::new(|_| unreachable!()),
            None,
        );
        send.tokens(&CostSnapshot {
            input_tokens: 42,
            ..CostSnapshot::default()
        });
        let (wake, _) = view.pending_wake(Instant::now()).unwrap();
        wake.wait(Duration::ZERO);
        assert!(send.finish(Err("Session changed")));
        assert!(view.poll_session_usage(SystemTime::now()));
        assert!(view.body_text().contains("Session changed"));
        assert!(!view.body_text().contains("Input tokens"));
        assert!(view.pending_wake(Instant::now()).is_none());
    }

    #[test]
    fn usage_context_starts_on_selection_and_stays_with_its_summary() {
        let (send_summary, summary_rx) = SummarySender::channel();
        let (send_context, context_rx) = oneshot::channel();
        let (started, mut observed) = oneshot::channel();
        let mut view = ScreenView::loading_session_usage(
            summary_rx,
            "1.0".into(),
            Box::new(move |revision| {
                started
                    .send(serde_json::to_value(revision).unwrap())
                    .unwrap();
                context_rx
            }),
            None,
        );
        assert!(send_summary.finish(Ok(summary())));
        assert!(view.poll_session_usage(SystemTime::now()));
        key(&mut view, KeyCode::Right);
        assert!(view.body_text().contains("Example title") && view.body_text().contains("/work"));
        assert_eq!(observed.try_recv(), Err(TryRecvError::Empty));
        key(&mut view, KeyCode::Tab);
        assert_eq!(
            observed.try_recv().unwrap()["contentRevision"],
            "fixture-revision"
        );
        assert!(view.body_text().contains("Loading context"));
        key(&mut view, KeyCode::Right);
        assert!(send_context
            .send(Ok(Context {
                used: 300,
                capacity: 1000,
                categories: vec![]
            }))
            .is_ok());
        assert!(!view.poll_session_usage(SystemTime::now()));
        key(&mut view, KeyCode::BackTab);
        assert!(view.body_text().contains("30%"));
        key(&mut view, KeyCode::Left);
        assert!(view.body_text().contains("300 / 1,000 tokens"));
        assert!(!view.poll_session_usage(SystemTime::now()));
    }

    #[test]
    fn usage_changed_or_dismissed_drops_owned_work() {
        let (send_summary, summary_rx) = SummarySender::channel();
        let (send_context, context_rx) = oneshot::channel();
        let (send_week, week_rx) = oneshot::channel();
        let take_week = RefCell::new(Some(week_rx));
        let mut view = ScreenView::loading_session_usage(
            summary_rx,
            "1.0".into(),
            Box::new(|_| context_rx),
            Some(Box::new(move |_| take_week.borrow_mut().take().unwrap())),
        );
        key(&mut view, KeyCode::Left);
        assert!(send_summary.finish(Ok(summary())));
        assert!(view.poll_session_usage(SystemTime::now()));
        view.refresh_from_owner(OwnerViewUpdate::SessionUsageChanged);
        assert!(send_context.is_closed() && send_week.is_closed());
        assert!(view.body_text().contains("Run /usage again."));

        let (send_summary, summary_rx) = SummarySender::channel();
        let view = ScreenView::loading_session_usage(
            summary_rx,
            "1.0".into(),
            Box::new(|_| unreachable!()),
            None,
        );
        drop(view);
        assert!(send_summary.cancel.is_cancelled());
    }

    #[test]
    fn usage_api_key_does_not_request_a_week() {
        let (send_summary, summary_rx) = SummarySender::channel();
        let mut view = ScreenView::loading_session_usage(
            summary_rx,
            "1.0".into(),
            Box::new(|_| unreachable!()),
            Some(Box::new(|_| panic!("unexpected quota read"))),
        );
        let mut summary = summary();
        summary.report.account.as_mut().unwrap().auth_kind = AccountAuthKind::ApiKey;
        assert!(send_summary.finish(Ok(summary)));
        assert!(view.poll_session_usage(SystemTime::now()));
        assert!(!view.body_text().contains("Weekly limit"));
        assert!(view.body_text().contains("Output tokens"));
    }
}
