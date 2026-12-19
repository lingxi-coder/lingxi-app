//! Startup-only catalog actions. Preview and rename retain the file selected
//! when opening the dialog. Neither action opens a model session.
use super::*;
use std::io;

pub trait ResumeCatalog<T> {
    fn current_branch(&self) -> String;
    fn rows(&self, all_projects: bool, branch: Option<&str>) -> io::Result<Vec<ResumeRow>>;
    fn preview(
        &self,
        selection: &ResumeSelection,
        receipt: &T,
    ) -> io::Result<Vec<crate::RenderedMessage>>;
    fn rename(&self, selection: &ResumeSelection, receipt: &T, title: &str) -> io::Result<()>;
}

#[derive(Default)]
pub(super) struct CatalogState {
    pub enabled: bool,
    pub all_projects: bool,
    pub branch: Option<String>,
    pub notice: Option<String>,
}

impl CatalogState {
    pub fn new(enabled: bool) -> Self {
        Self {
            enabled,
            ..Self::default()
        }
    }

    pub fn no_sessions(&self, state: &ResumeState) -> bool {
        state.is_empty() && !self.all_projects && self.branch.is_none()
    }

    fn reload<T>(&self, state: &mut ResumeState, host: &dyn ResumeCatalog<T>) -> io::Result<()> {
        let previous = state.selected_row().map(|row| row.transcript_path.clone());
        let mut next = ResumeState::new(host.rows(self.all_projects, self.branch.as_deref())?);
        next.query.clone_from(&state.query);
        next.in_search_mode = state.in_search_mode;
        if let Some(path) = previous {
            next.selected = next
                .filtered()
                .iter()
                .position(|r| r.transcript_path == path)
                .unwrap_or(0);
        }
        *state = next;
        Ok(())
    }

    pub fn help_lines(&self, state: &ResumeState, width: u16, dim: Style) -> Vec<Line<'static>> {
        let enter = if state.selected_row().is_some() {
            "enter to resume · "
        } else {
            ""
        };
        let projects = if self.all_projects {
            "only show current repo"
        } else {
            "show all projects"
        };
        let branch = if self.branch.is_some() {
            "show all branches"
        } else {
            "only show current branch"
        };
        let help = format!("space to preview · {enter}ctrl+a to {projects} · ctrl+b to {branch} · ctrl+r to rename · esc to close");
        let mut lines = Vec::new();
        let mut line = String::from("  ");
        for word in help.split_inclusive(' ') {
            if line.len() > 2
                && line.chars().count() + word.chars().count()
                    > usize::from(width.saturating_sub(2))
            {
                lines.push(Line::styled(line, dim));
                line = String::from("  ");
            }
            line.push_str(word);
        }
        lines.push(Line::styled(line, dim));
        lines
    }
}

pub(super) enum Dialog<T> {
    Browse,
    Preview {
        selection: ResumeSelection,
        receipt: T,
        messages: Vec<crate::RenderedMessage>,
        cached: Option<(u16, Vec<Line<'static>>)>,
        offset: usize,
    },
    Rename {
        selection: ResumeSelection,
        receipt: T,
        title: String,
    },
}

pub(super) enum Action<T> {
    Browse,
    Handled,
    Mount(ResumeSelection, T),
}

impl<T> Dialog<T> {
    pub fn render(&mut self, frame: &mut ratatui::Frame<'_>, theme: &Theme) -> bool {
        let area = frame.area();
        let dim = Style::default().fg(crate::style_adapter::to_ratatui(theme.dim));
        let rule = || Line::styled("─".repeat(usize::from(area.width)), dim);
        let lines = match self {
            Self::Browse => return false,
            Self::Rename { title, .. } => vec![
                Line::default(),
                rule(),
                Line::from("  Resume session"),
                Line::default(),
                Line::styled("  ⌕ type to search", dim),
                Line::default(),
                Line::from("  New session name"),
                Line::from(format!("  > {title}")),
                Line::default(),
                Line::styled("  enter to save · esc to cancel", dim),
            ],
            Self::Preview {
                messages,
                cached,
                offset,
                ..
            } => {
                if cached
                    .as_ref()
                    .is_none_or(|(width, _)| *width != area.width)
                {
                    let mut lines = vec![
                        Line::styled(format!("  {}", branding::PRODUCT_NAME), dim),
                        Line::default(),
                    ];
                    for msg in messages.iter() {
                        lines.extend(
                            crate::message::render_message(
                                msg,
                                usize::from(area.width),
                                theme,
                                false,
                            )
                            .iter()
                            .map(crate::render::styled_line_to_ratatui),
                        );
                        lines.push(Line::default());
                    }
                    *cached = Some((area.width, lines));
                }
                let (_, lines) = cached.as_ref().expect("preview rendered");
                let count = usize::from(area.height.saturating_sub(3));
                *offset = (*offset).min(lines.len().saturating_sub(count));
                let mut visible = lines
                    .iter()
                    .skip(*offset)
                    .take(count)
                    .cloned()
                    .collect::<Vec<_>>();
                visible.push(rule());
                visible.push(Line::styled(format!("  {} messages", messages.len()), dim));
                visible.push(Line::styled(
                    "  ↑/↓ to scroll · enter to resume · esc to go back",
                    dim,
                ));
                visible
            }
        };
        frame.render_widget(Paragraph::new(lines), area);
        true
    }

    pub fn handle(
        &mut self,
        state: &mut ResumeState,
        scope: &mut CatalogState,
        host: &dyn ResumeCatalog<T>,
        capture: &mut impl FnMut(&ResumeSelection) -> io::Result<T>,
        key: KeyEvent,
    ) -> io::Result<Action<T>> {
        scope.notice = None;
        let ctrl = key.modifiers.contains(KeyModifiers::CONTROL);
        match self {
            Self::Preview { offset, .. } => {
                match key.code {
                    KeyCode::Esc | KeyCode::Char(' ') => *self = Self::Browse,
                    KeyCode::Down => *offset = offset.saturating_add(1),
                    KeyCode::Up => *offset = offset.saturating_sub(1),
                    KeyCode::Enter => {
                        if let Self::Preview {
                            selection, receipt, ..
                        } = std::mem::replace(self, Self::Browse)
                        {
                            return Ok(Action::Mount(selection, receipt));
                        }
                    }
                    _ => {}
                }
                return Ok(Action::Handled);
            }
            Self::Rename {
                selection,
                receipt,
                title,
            } => {
                match key.code {
                    KeyCode::Esc => *self = Self::Browse,
                    KeyCode::Enter if !title.trim().is_empty() => {
                        host.rename(selection, receipt, title.trim())?;
                        *self = Self::Browse;
                        scope.reload(state, host)?;
                    }
                    KeyCode::Backspace => {
                        title.pop();
                    }
                    KeyCode::Char('u') if ctrl => title.clear(),
                    KeyCode::Char(ch) if !ctrl && !ch.is_control() => title.push(ch),
                    _ => {}
                }
                return Ok(Action::Handled);
            }
            Self::Browse => {}
        }
        if state.in_search_mode {
            return Ok(Action::Browse);
        }
        if ctrl && matches!(key.code, KeyCode::Char('a' | 'b')) {
            let mut next = CatalogState {
                enabled: true,
                all_projects: scope.all_projects,
                branch: scope.branch.clone(),
                notice: None,
            };
            if key.code == KeyCode::Char('a') {
                next.all_projects = !next.all_projects;
            } else {
                next.branch = if scope.branch.is_some() {
                    None
                } else {
                    Some(host.current_branch())
                };
            }
            next.reload(state, host)?;
            *scope = next;
            return Ok(Action::Handled);
        }
        let preview = key.code == KeyCode::Char(' ') && key.modifiers.is_empty();
        let rename = ctrl && key.code == KeyCode::Char('r');
        if !preview && !rename {
            return Ok(Action::Browse);
        }
        if let Some(row) = state.selected_row() {
            let selection = ResumeSelection {
                uuid: row.uuid,
                transcript_path: row.transcript_path.clone(),
            };
            let receipt = capture(&selection)?;
            *self = if preview {
                let messages = host.preview(&selection, &receipt)?;
                Self::Preview {
                    selection,
                    receipt,
                    messages,
                    cached: None,
                    offset: 0,
                }
            } else {
                Self::Rename {
                    selection,
                    receipt,
                    title: row.title.clone(),
                }
            };
        }
        Ok(Action::Handled)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use uuid::Uuid;

    struct Fake;
    impl ResumeCatalog<u8> for Fake {
        fn current_branch(&self) -> String {
            "main".to_owned()
        }
        fn rows(&self, all: bool, branch: Option<&str>) -> io::Result<Vec<ResumeRow>> {
            Ok(if branch.is_some() {
                Vec::new()
            } else {
                vec![ResumeRow {
                    uuid: Uuid::nil(),
                    transcript_path: PathBuf::from("/test/session.jsonl"),
                    title: if all { "All" } else { "Current" }.to_owned(),
                    metadata_label: String::new(),
                }]
            })
        }
        fn preview(
            &self,
            _: &ResumeSelection,
            receipt: &u8,
        ) -> io::Result<Vec<crate::RenderedMessage>> {
            assert_eq!(*receipt, 42);
            Ok(vec![])
        }
        fn rename(&self, _: &ResumeSelection, _: &u8, _: &str) -> io::Result<()> {
            panic!("a cancelled rename must not invoke the writer")
        }
    }
    #[test]
    fn preview_enter_uses_original_capture_and_cancelled_rename_never_writes() {
        let mut state = ResumeState::new(Fake.rows(false, None).unwrap());
        let mut scope = CatalogState::new(true);
        let mut dialog = Dialog::Browse;
        let mut calls = 0;
        let mut press = |code, modifiers| {
            dialog
                .handle(
                    &mut state,
                    &mut scope,
                    &Fake,
                    &mut |_| {
                        calls += 1;
                        Ok(42)
                    },
                    KeyEvent::new(code, modifiers),
                )
                .unwrap()
        };
        press(KeyCode::Char('r'), KeyModifiers::CONTROL);
        press(KeyCode::Char('x'), KeyModifiers::NONE);
        press(KeyCode::Esc, KeyModifiers::NONE);
        press(KeyCode::Char(' '), KeyModifiers::NONE);
        assert!(matches!(
            press(KeyCode::Enter, KeyModifiers::NONE),
            Action::Mount(_, 42)
        ));
        assert_eq!(calls, 2);
    }

    #[test]
    fn empty_branch_filter_can_be_reversed_without_dropping_the_project_scope() {
        let mut state = ResumeState::new(Fake.rows(false, None).unwrap());
        let mut scope = CatalogState::new(true);
        let mut dialog = Dialog::Browse;
        for ch in ['a', 'b', 'b'] {
            dialog
                .handle(
                    &mut state,
                    &mut scope,
                    &Fake,
                    &mut |_| panic!("no capture during filters"),
                    KeyEvent::new(KeyCode::Char(ch), KeyModifiers::CONTROL),
                )
                .unwrap();
            assert!(scope.all_projects);
            assert_eq!(state.is_empty(), scope.branch.is_some());
        }
        assert_eq!(state.selected_row().unwrap().title, "All");
    }
}
