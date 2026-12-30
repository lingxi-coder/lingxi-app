import { desktopHost } from '../bridge/bridgeConnection';
import { useI18n } from '../i18n/useI18n';
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import type { AskQuestionDto, AskUserQuestionRequestDto } from '@lingxi/bridge-client';

import { DesktopDialogActions, DesktopDialogButton } from './DesktopDialog';
import { useQuestionDictation, type QuestionAudio } from './useQuestionDictation';
import { DictationWaveform } from './DictationWaveform';
import { Icon } from './Icon';
import { useT } from '../theme/ThemeContext';

export interface AskUserQuestionPromptProps {
  audio?: QuestionAudio;
  onAudioSettings?(): void;
  request: AskUserQuestionRequestDto | null;
  onSubmit(requestId: number, answers: Record<string, string>): void;
  onCancel(requestId: number): void;
}

interface QuestionAnswer {
  selected: Set<string>;
  other: string;
  useOther: boolean;
}

const EMPTY_ANSWER: QuestionAnswer = { selected: new Set(), other: '', useOther: false };

function emptyAnswers(request: AskUserQuestionRequestDto | null): QuestionAnswer[] {
  return request?.questions.map(() => ({ ...EMPTY_ANSWER, selected: new Set<string>() })) ?? [];
}

function answerText(question: AskQuestionDto, answer: QuestionAnswer): string | null {
  const other = answer.other.trim();
  if (!question.multi_select) {
    if (answer.useOther) return other || null;
    return question.options.find((option) => answer.selected.has(option.label))?.label ?? null;
  }
  const labels = question.options
    .filter((option) => answer.selected.has(option.label))
    .map((option) => option.label);
  if (answer.useOther && other) labels.push(other);
  return labels.length > 0 ? labels.join(', ') : null;
}

export function AskUserQuestionPrompt({ audio, onAudioSettings, request, onSubmit, onCancel }: AskUserQuestionPromptProps) {
  const { tr } = useI18n();
  const t = useT();
  const [expandedQuestion, setExpandedQuestion] = useState<number | null>(0);
  const [answers, setAnswers] = useState<QuestionAnswer[]>(() => emptyAnswers(request));
  const questionTriggers = useRef<Array<HTMLButtonElement | null>>([]);
  const submitButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    setExpandedQuestion(0);
    setAnswers(emptyAnswers(request));
  }, [request?.request_id]);

  const input = useRef<HTMLInputElement>(null);
  const focusTranscript = useRef(false);
  const dictation = useQuestionDictation(audio, request?.request_id, expandedQuestion, (text) => {
    setAnswers(previous => previous.map((answer, index) => index !== expandedQuestion ? answer : {
      ...answer, other: [answer.other.trimEnd(), text].filter(Boolean).join(' '), useOther: true,
      selected: request?.questions[index]?.multi_select ? answer.selected : new Set<string>(),
    }));
    focusTranscript.current = true;
  });
  const busy = dictation.phase !== 'idle';
  useEffect(() => {
    if (busy || !focusTranscript.current) return;
    focusTranscript.current = false;
    input.current?.focus();
  }, [busy]);
  const micLabel = busy ? tr('desktop_chat_stop_recording') : tr('desktop_chat_start_recording');

  if (!request || request.questions.length === 0) return null;

  const commitAnswer = (questionIndex: number, next: QuestionAnswer, advance = false) => {
    const nextAnswers = answers.map((entry, index) => index === questionIndex ? next : entry);
    setAnswers(nextAnswers);
    if (advance && request.questions.length > 1) {
      const firstUnanswered = request.questions.findIndex((question, index) =>
        !answerText(question, nextAnswers[index] ?? EMPTY_ANSWER),
      );
      setExpandedQuestion(firstUnanswered >= 0 ? firstUnanswered : null);
      if (firstUnanswered >= 0) questionTriggers.current[firstUnanswered]?.focus();
      else submitButton.current?.focus();
    }
  };

  const toggleOption = (questionIndex: number, label: string) => {
    const question = request.questions[questionIndex];
    const answer = answers[questionIndex] ?? EMPTY_ANSWER;
    if (!question) return;
    if (!question.multi_select) {
      commitAnswer(questionIndex, { ...answer, selected: new Set([label]), useOther: false }, true);
      return;
    }
    const selected = new Set(answer.selected);
    if (selected.has(label)) selected.delete(label);
    else selected.add(label);
    commitAnswer(questionIndex, { ...answer, selected });
  };

  const submit = () => {
    if (busy) return;
    const result: Record<string, string> = {};
    for (const [index, question] of request.questions.entries()) {
      const value = answerText(question, answers[index] ?? EMPTY_ANSWER);
      if (!value) return;
      result[question.question] = value;
    }
    onSubmit(request.request_id, result);
  };

  const answeredCount = request.questions.reduce(
    (count, question, index) => count + Number(Boolean(answerText(question, answers[index] ?? EMPTY_ANSWER))),
    0,
  );
  const composerIndex = expandedQuestion ?? 0;
  const composerAnswer = answers[composerIndex] ?? EMPTY_ANSWER;
  const dialogVariables = {
    '--dialog-window': t.windowBg,
    '--dialog-surface': t.surface,
    '--dialog-surface-hover': t.surfaceHover,
    '--dialog-border': t.border,
    '--dialog-border-strong': t.borderStrong,
    '--dialog-text': t.text,
    '--dialog-text-2': t.text2,
    '--dialog-text-3': t.text3,
    '--dialog-accent': t.text,
    '--question-tint': t.accent2,
    '--dialog-accent-border': t.borderStrong,
    '--dialog-danger': t.danger,
  } as CSSProperties;

  return (
    <section
      className="inline-interaction-card interaction-prompt ask-user-question-inline"
      style={dialogVariables}
      role="region"
      aria-labelledby="lingxi-ask-heading"
      aria-describedby="lingxi-ask-instructions"
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          onCancel(request.request_id);
        }
      }}
    >
      <header className="inline-interaction-header">
        <span className="inline-interaction-heading-icon" aria-hidden="true">
          <Icon name="question" size={16} stroke={1.7} />
        </span>
        <h2 id="lingxi-ask-heading">{request.questions.length === 1 ? tr('decision_question') : tr('desktop_interaction_question_count', request.questions.length)}</h2>
        {request.questions.length > 1 && <span className="ask-dialog-progress" role="status">{tr('desktop_interaction_answered_count', answeredCount, request.questions.length)}</span>}
        <button
          type="button"
          className="inline-interaction-close"
          aria-label={tr('desktop_interaction_skip_request')}
          title={tr('desktop_interaction_skip')}
          onClick={() => onCancel(request.request_id)}
        >
          <Icon name="x" size={14} stroke={1.8} />
        </button>
      </header>

      <div className="inline-interaction-body ask-dialog-body">
        <p id="lingxi-ask-instructions" className="ask-dialog-instructions ask-dialog-sr-only">
          {request.questions.length === 1
            ? (request.questions[0]?.multi_select ? tr('desktop_interaction_choose_multiple') : tr('desktop_interaction_choose_single'))
            : tr('desktop_interaction_answer_instructions')}
        </p>
        {request.timeout_secs !== undefined && (
          <p className="ask-dialog-timeout">
            <Icon name="clock" size={14} stroke={1.8} />
            <span>{tr('desktop_interaction_timeout', request.timeout_secs)}</span>
          </p>
        )}

        <div className="ask-dialog-question-list">
          {request.questions.map((question, questionIndex) => {
            const answer = answers[questionIndex] ?? EMPTY_ANSWER;
            const currentAnswer = answerText(question, answer);
            const expanded = expandedQuestion === questionIndex;
            const optionListId = `ask-question-${request.request_id}-${questionIndex}-options`;
            return (
              <section
                key={`${questionIndex}-${question.question}`}
                className="ask-dialog-question-card"
                data-expanded={expanded}
                data-answered={Boolean(currentAnswer)}
              >
                <button
                  type="button"
                  disabled={request.questions.length === 1}
                  className="ask-dialog-question-trigger"
                  ref={(node) => { questionTriggers.current[questionIndex] = node; }}
                  aria-expanded={expanded}
                  aria-controls={optionListId}
                  onClick={() => setExpandedQuestion(expanded && request.questions.length > 1 ? null : questionIndex)}
                >
                  <span className="ask-dialog-question-index" aria-hidden="true">{questionIndex + 1}</span>
                  <span className="ask-dialog-question-copy">
                    <span className="ask-dialog-question-header">{question.header}</span>
                    <span className="ask-dialog-question-title">{question.question}</span>
                    {!expanded && (
                      <span className="ask-dialog-answer-summary" data-empty={!currentAnswer}>
                        {currentAnswer ?? tr('desktop_interaction_choose_answer')}
                      </span>
                    )}
                  </span>
                  <span className="ask-dialog-question-trailing" aria-hidden="true">
                    {currentAnswer && <Icon name="check" size={15} stroke={2} />}
                    <Icon name={expanded ? 'chevron' : 'chevronR'} size={15} stroke={1.8} />
                  </span>
                </button>

                {expanded && (
                  <fieldset id={optionListId} className="ask-dialog-options">
                    <legend className="ask-dialog-legend">
                      {question.multi_select ? tr('desktop_interaction_select_multiple') : tr('desktop_interaction_select_single')}
                    </legend>
                    {question.options.map((option, optionIndex) => (
                      <label key={option.label} className="ask-dialog-option">
                        <input
                          type={question.multi_select ? 'checkbox' : 'radio'}
                          name={`ask-${request.request_id}-${questionIndex}`}
                          checked={answer.selected.has(option.label)}
                          onChange={() => toggleOption(questionIndex, option.label)}
                        />
                        <span className="ask-dialog-option-index" aria-hidden="true">
                          {question.multi_select && answer.selected.has(option.label) ? <Icon name="check" size={14} stroke={2.4} /> : optionIndex + 1}
                        </span>
                        <span className="ask-dialog-option-copy">
                          <span className="ask-dialog-option-title">{option.label}</span>
                          {option.description && <span className="ask-dialog-option-description">{option.description}</span>}
                          {option.preview && <span className="ask-dialog-option-preview">{option.preview}</span>}
                        </span>
                        <span className="ask-dialog-option-arrow" aria-hidden="true"><Icon name="arrowLeft" size={20} stroke={1.6} style={{ rotate: '180deg' }} /></span>
                      </label>
                    ))}
                  </fieldset>
                )}
              </section>
            );
          })}
        </div>
      </div>

      <footer className="inline-interaction-footer ask-dialog-footer">
        {dictation.error && <div role="alert" className="ask-dialog-error">
          <bdi>{dictation.error}</bdi>
          {onAudioSettings && <button type="button" onClick={onAudioSettings}>{tr('audio_guide_settings')}</button>}
          {dictation.retry && <button type="button" onClick={dictation.retry}>{tr('common_retry')}</button>}
        </div>}
        <div className="ask-dialog-composer">
          {expandedQuestion !== null && <>
            {busy && <DictationWaveform audio={desktopHost()?.audio} height={28} />}
            <svg style={{ display: busy ? 'none' : undefined }} width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinejoin="round" aria-hidden="true">
              <path d="M3 17l1.2-4.7L13.5 3a2.5 2.5 0 0 1 3.5 3.5l-9.3 9.3L3 17ZM12 4.5 15.5 8" />
            </svg>
            <input
              ref={input}
              hidden={busy}
              aria-label={tr('desktop_interaction_own_answer', composerIndex + 1)}
              value={composerAnswer.other}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  event.stopPropagation();
                  submit();
                }
              }}
              onChange={(event) => commitAnswer(composerIndex, {
                ...composerAnswer,
                selected: request.questions[composerIndex]?.multi_select ? composerAnswer.selected : new Set<string>(),
                other: event.target.value, useOther: Boolean(event.target.value.trim()),
              })}
              className="ask-dialog-composer-input"
              placeholder={tr('desktop_interaction_own_response')}
            />
            {dictation.available && (
              <button type="button" className="ask-dialog-mic" aria-label={micLabel} title={micLabel}
                aria-pressed={busy} disabled={dictation.phase === 'starting' || dictation.phase === 'finishing'}
                onClick={() => void dictation.toggle()}>
                <Icon name={busy ? 'stop' : 'mic'} size={17} stroke={1.8} />
              </button>
            )}
          </>}
          <DesktopDialogActions>
            <DesktopDialogButton variant="cancel" onClick={() => onCancel(request.request_id)}>
              {tr('desktop_interaction_skip')}
            </DesktopDialogButton>
            <DesktopDialogButton ref={submitButton} disabled={busy || answeredCount !== request.questions.length} variant="primary" onClick={submit}>
              {tr('composer_send')}
            </DesktopDialogButton>
          </DesktopDialogActions>
        </div>
      </footer>
    </section>
  );
}
