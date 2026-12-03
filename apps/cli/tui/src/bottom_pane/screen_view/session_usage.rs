use super::{group_digits, row, ScreenView};
use crate::resume::ResumeRow;
use crate::session::{UsageAccounts, WeekReading};
use lingxi_core::host::provider_accounts::AccountAuthKind;
use lingxi_core::host::{CostSnapshot, OrchestratorHandle};
use ratatui::text::Line;
use std::cell::Cell;
use std::future::Future;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::oneshot::{self, error::TryRecvError, Receiver};
use tui_core::session_usage::{
    AccountSelection, Context, RecentRoute, SessionUsage, UsageRevision,
};

struct Summary {
    report: SessionUsage,
    cost: CostSnapshot,
    title: Option<String>,
}

type Read<T> = Receiver<Result<T, &'static str>>;
type ContextLoader = Box<dyn FnOnce(UsageRevision) -> Read<Context>>;
type WeekLoader = Box<dyn Fn(AccountSelection) -> Receiver<WeekReading>>;

pub(super) struct UsageState {
    summary: Option<Read<Summary>>,
    summary_polls: Cell<usize>,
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
    let work = async move {
        tokio::select! {
            biased;
            _ = sender.closed() => {}
            value = read => { let _ = sender.send(value); }
        }
    };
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
    receiver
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
        let summary = background_read(async move {
            let directory = accounts.as_ref().and_then(|a| (a.directory)());
            // Observe dismissal after a synchronous directory read before accessing the engine.
            tokio::task::yield_now().await;
            let (report, cost) = SessionUsage::read(
                handle.as_ref(),
                directory.as_ref(),
                route.as_ref(),
                accounts.as_ref().map(|a| &a.live),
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
        });
        Self::loading_session_usage(summary, version, load_context, load_week)
    }

    fn loading_session_usage(
        summary: Read<Summary>,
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
            summary_polls: Cell::default(),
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
        if let Some(result) = completed(&mut state.summary) {
            let summary =
                match result.unwrap_or(Err("Session usage unavailable. Run /usage again.")) {
                    Ok(summary) => summary,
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
    pub(super) fn next_summary_poll(&self) -> Option<Duration> {
        self.summary.as_ref()?;
        let index = self.summary_polls.get();
        let delay = *[2, 4, 8].get(index)?;
        self.summary_polls.set(index + 1);
        Some(Duration::from_millis(delay))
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
    fn usage_short_input_polls_end_on_budget_completion_or_dismissal() {
        use crate::bottom_pane::BottomPane;
        use tui_core::theme::Theme;
        let mut pane = BottomPane::new(Theme::dark());
        let normal = Duration::from_millis(50);
        let (slow, pending) = oneshot::channel();
        pane.show_view(Box::new(ScreenView::loading_session_usage(
            pending,
            "1".into(),
            Box::new(|_| unreachable!()),
            None,
        )));
        for ms in [2, 4, 8, 50, 50] {
            assert_eq!(
                pane.next_input_poll_timeout(normal),
                Duration::from_millis(ms)
            );
            assert!(!pane.handle_view_tick(Instant::now()).1);
            assert!(!pane.active_view_needs_redraw());
        }
        pane.handle_key(KeyEvent::from(KeyCode::Esc));
        assert!(slow.is_closed());
        assert_eq!(pane.next_input_poll_timeout(normal), normal);

        let (fast, summary_rx) = oneshot::channel();
        let (week, week_rx) = oneshot::channel();
        let take_week = RefCell::new(Some(week_rx));
        pane.show_view(Box::new(ScreenView::loading_session_usage(
            summary_rx,
            "1".into(),
            Box::new(|_| unreachable!()),
            Some(Box::new(move |_| take_week.borrow_mut().take().unwrap())),
        )));
        assert_eq!(
            pane.next_input_poll_timeout(normal),
            Duration::from_millis(2)
        );
        assert!(fast.send(Ok(summary())).is_ok());
        assert!(pane.handle_view_tick(Instant::now()).1);
        assert!(!week.is_closed());
        assert_eq!(pane.next_input_poll_timeout(normal), normal);
        assert!(!pane.handle_view_tick(Instant::now()).1);
        pane.handle_key(KeyEvent::from(KeyCode::Esc));
        assert!(week.is_closed());
        assert_eq!(pane.next_input_poll_timeout(normal), normal);

        let (dismissed, pending) = oneshot::channel();
        pane.show_view(Box::new(ScreenView::loading_session_usage(
            pending,
            "1".into(),
            Box::new(|_| unreachable!()),
            None,
        )));
        assert_eq!(
            pane.next_input_poll_timeout(normal),
            Duration::from_millis(2)
        );
        pane.handle_key(KeyEvent::from(KeyCode::Esc));
        assert!(dismissed.is_closed());
        assert_eq!(pane.next_input_poll_timeout(normal), normal);
    }

    #[test]
    fn usage_summary_week_and_reset_each_redraw_once_without_input() {
        let (send_summary, summary_rx) = oneshot::channel();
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
        assert!(send_summary.send(Ok(summary())).is_ok());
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

    #[test]
    fn usage_context_starts_on_selection_and_stays_with_its_summary() {
        let (send_summary, summary_rx) = oneshot::channel();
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
        assert!(send_summary.send(Ok(summary())).is_ok());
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
        let (send_summary, summary_rx) = oneshot::channel();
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
        assert!(send_summary.send(Ok(summary())).is_ok());
        assert!(view.poll_session_usage(SystemTime::now()));
        view.refresh_from_owner(OwnerViewUpdate::SessionUsageChanged);
        assert!(send_context.is_closed() && send_week.is_closed());
        assert!(view.body_text().contains("Run /usage again."));

        let (send_summary, summary_rx) = oneshot::channel();
        let view = ScreenView::loading_session_usage(
            summary_rx,
            "1.0".into(),
            Box::new(|_| unreachable!()),
            None,
        );
        drop(view);
        assert!(send_summary.is_closed());
    }

    #[test]
    fn usage_api_key_does_not_request_a_week() {
        let (send_summary, summary_rx) = oneshot::channel();
        let mut view = ScreenView::loading_session_usage(
            summary_rx,
            "1.0".into(),
            Box::new(|_| unreachable!()),
            Some(Box::new(|_| panic!("unexpected quota read"))),
        );
        let mut summary = summary();
        summary.report.account.as_mut().unwrap().auth_kind = AccountAuthKind::ApiKey;
        assert!(send_summary.send(Ok(summary)).is_ok());
        assert!(view.poll_session_usage(SystemTime::now()));
        assert!(!view.body_text().contains("Weekly limit"));
        assert!(view.body_text().contains("Output tokens"));
    }
}
