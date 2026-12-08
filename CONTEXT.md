# Adaptive English Interview Coach

This context defines the language of a focused coaching product for practising English interviews for AI and software roles in Taiwan's technology sector.

## Language

**Target Learner**:
A job seeker who can read technical English but needs practice expressing relevant, structured answers in English interviews for AI or software roles in Taiwan's technology sector.
_Avoid_: English learner, student, user

**Interview Coach**:
The product that guides repeated, job-specific interview practice and helps the Target Learner improve recurring weaknesses over time.
_Avoid_: English tutor, chatbot, interviewer bot

**Practice Loop**:
A job-specific practice session in which the Target Learner answers one question, receives evidence-based feedback, and retains a focus for future practice; a second answer and comparison are optional.
_Avoid_: Lesson, chat session, mock interview

**Written Answer Draft（文字作答草稿）**:
The learner's unfinished written response to a selected question, which can be resumed before submission as an Answer Attempt; a revision draft remains distinct from the previously submitted answer.
_Avoid_: Submitted answer, completed practice, speech transcript draft

**Answer Attempt**:
One learner-submitted spoken or written response to a Job-grounded Interview Question or Common Question, represented by its transcript for coaching and comparison; generated English assistance is not an Answer Attempt.
_Avoid_: Final answer, message, recording

**Practice Record**:
The locally retained evidence of a completed or partial Practice Loop, including its question, transcripts, Feedback Reports, comparison, and Focus Point, with an associated local recording for spoken answers when available. A recording preserves the original speech even if the learner later corrects the transcript; older records may contain transcripts only.
_Avoid_: Chat history, audio archive, model trace

**Redo**:
A new Practice Record for the same Job-grounded Interview Question and Job Snapshot as an earlier Practice Record whose last Answer Attempt had a level of 1 in one rating dimension, or of 2 or lower in two. The learner chooses to start it from seven to thirty days after the earlier record was completed; it starts with no answers, so its first Answer Attempt is rated without the earlier answers, and the earlier record is never changed. Each Practice Record has at most one Redo, a Redo is not redone while its earlier Practice Record exists, and Common Questions and Short Mock Sessions have none. A Redo is local and learner-deletable; deleting the earlier record leaves it an ordinary Practice Record.
_Avoid_: Retake, Revision, Repeat question, Reminder

**Answer Recording（回答錄音）**:
The retained local audio of one submitted spoken Answer Attempt, associated with that specific answer version and deleted with its owning practice data. It is evidence of what the learner actually said, not a scored artifact; editing the transcript afterwards never alters or re-cuts it, and the interface labels an edited transcript so the audio is not presented as matching it.
_Avoid_: Audio archive, voice sample, pronunciation evidence

**Feedback Report**:
A structured, transcript-grounded evaluation of one Answer Attempt across relevance, support, structure, and English expression, with one strength and one priority improvement. Support means experience evidence for experience questions and reasoning, assumptions, examples, or trade-offs for technical and hypothetical questions; bilingual explanations express the same assessment with shared ratings and original quotations.
_Avoid_: Overall grade, personality assessment, free-form critique

**Rating Run**:
One rating of an Answer Attempt by the model. One, three or five Rating Runs are configured for a Feedback Report; with more than one, each rating dimension keeps the median level of the valid runs, and the report is saved only when a majority of the configured runs is valid. A report may be built from fewer runs than configured: an invalid run is left out, and once a majority is valid a run that no longer fits the time budget is not made.
_Avoid_: Vote, retry, second opinion

**Low-Confidence Rating**:
A rating dimension whose Rating Runs disagreed enough that the stored level is uncertain. It describes the instability of the rating, never the learner, and a change in such a dimension between two attempts of one Practice Record is not treated as comparable. The Skill Model still counts it, at half weight.
_Avoid_: Wrong rating, low score, weak answer

**Demonstration Rating**:
A rating produced by a deterministic demonstration provider, either the local fake or the Public Demo Workspace's answer-length model, rather than by a language model. It shows how the product works and is never an assessment of the Answer Attempt.
_Avoid_: AI rating, real rating, grade, evaluation result

**Simulated Candidate**:
A synthetic answer replayed through the coach by the evaluation to check how it handles answers a learner sometimes gives badly. Four personas are constructed in code (repeating, gibberish, empty, far too long) and two are model-played personas (strong, weak) kept as fixtures; the committed ones were written and reviewed by AI. A simulated result is pipeline evidence only: it is never rating quality, a persona loop or human judgment.
_Avoid_: Test user, persona loop, synthetic learner

**Spot-Check Cell**:
One Evaluation Case and one rating dimension in a saved evaluation run, holding the grader's three repeat levels and the approved AI label range. The review set is every cell where a repeat falls outside the AI range plus a seeded sample of the others, frozen before the owner sees any grader value.
_Avoid_: Sample, data point, test case

**Owner Verdict**:
The level the owner gives a Spot-Check Cell from the question, transcript and rubric anchors alone, without seeing the grader's level or the AI label. It is stored apart from the evaluation labels, never feeds the release gate, and is reported as human spot-checked on n cells.
_Avoid_: Human label, human-validated, ground truth

**Focus Point**:
The single highest-priority improvement selected from one Practice Loop for deliberate attention in a later attempt.
_Avoid_: Weakness, mistake list, study plan

**Recurring Weakness**:
A learner-confirmed problem or a pattern supported by evidence from at least two separate Practice Loops, tracked as active, improving, or resolved.
_Avoid_: One-off mistake, model memory, personality trait

**Merged Focus Point（合併的練習重點）**:
Two or more Focus Points that the learner has confirmed say the same thing in different words, shown as one card that lists every wording and counted as one item, with the evidence of all of them. Merging is always the learner's decision and can be undone; no Focus Point text is rewritten. A Merged Focus Point whose wordings come from at least two Practice Loops is a Recurring Weakness.
_Avoid_: Duplicate, automatic merge, corrected Focus Point

**Merge Suggestion（合併建議）**:
A pair of unresolved Focus Points proposed for merging, with a short reason, by the configured model or by a demonstration rule that compares wording only. It changes nothing until the learner accepts it, and it is never a judgement of the learner.
_Avoid_: Automatic merge, similarity score, match percentage

**Skill Model（能力變化）**:
The per-Question-Category, per-dimension view of recent ratings, derived on read from completed Practice Records with newer attempts weighted more. Only the first Answer Attempt of each completed Practice Record counts, because a revision is written after the learner has read the feedback. A Low-Confidence Rating counts at half weight, in its own dimension only. It is never stored and never combined across dimensions or Question Categories.
_Avoid_: Overall score, readiness score, average score, proficiency level, progress score, proof of improvement

**Local Workspace**:
The learner-controlled environment in which the application runs and personal artifacts are stored, while explicitly configured external providers may perform model inference or speech transcription.
_Avoid_: Fully offline system, hosted account, cloud workspace

**Public Demo Workspace（公開示範工作區）**:
A short-lived, isolated copy of synthetic seed data assigned to one anonymous visitor of the public portfolio demo. It expires automatically and must never contain or expose another visitor's data or the creator's Local Workspace.
_Avoid_: Local Workspace, hosted account, shared demo data

**Hosted AI Beta（託管 AI 測試版）**:
An access-restricted evaluation environment that processes synthetic or explicitly consented practice inputs with a real external AI provider under explicit usage limits and disclosures. It remains separate from the Public Demo Workspace and does not imply a durable hosted account or product.
_Avoid_: Public Demo Workspace, public AI demo, production hosted account

**Legacy Candidate Evidence Profile**:
An optional learner-approved collection of experience claims and proof points, each linked to a resume excerpt or explicitly confirmed by the learner, used to personalize coaching without limiting which job capabilities may be practised.
_Avoid_: Resume, generated biography, inferred experience

**Legacy Approved Evidence**:
A specific experience claim the learner has confirmed as accurate and defensible in an interview.
_Avoid_: Model inference, suggested story, keyword match

**Experience Gap**:
A capability in the Job Capability Map for which the learner has no Approved Evidence; it identifies a practice need and never makes the learner ineligible to practise the question.
_Avoid_: Disqualification, failure, missing keyword

**Job Search Profile**:
The Target Learner's editable criteria for discovering relevant openings, including desired roles, locations, seniority, work arrangements, priorities, and exclusions.
_Avoid_: Resume, learner profile, search prompt

**Job Snapshot**:
An immutable, time-stamped capture of one selected job posting and its source, used as reproducible evidence for analysis and practice.
_Avoid_: Live job, search result, cached page

**Curated Job Shortlist（精選職缺清單）**:
At most five retrieved postings selected for one search run, each with a Traditional Chinese fit rationale, a Fit Breakdown, its retrieval time, its source, and a link to the original posting. It is the coach's reading of public postings, never an employer assessment, an endorsement, or a ranking claim, and it is never padded to reach five.
_Avoid_: Job match score, recommendation engine, application shortlist

**Fit Breakdown（適配拆解）**:
The four separate parts of one shortlist entry: capabilities the learner already matches, capabilities that are transferable from adjacent experience, genuine gaps, and conditions the posting does not state. It never collapses into a single score, and "unknown" is a first-class outcome rather than a silent match or a silent gap. It is discovery-side analysis of a posting against the Practice Resume, not an Experience Gap against a Job Capability Map, and is never written into learner evidence.
_Avoid_: Fit score, match percentage, qualification verdict, Experience Gap

**Job Capability Map**:
A model-produced, source-linked description of the responsibilities, competencies, and evidence expectations inferred from selected Job Snapshots.
_Avoid_: Skill prediction, learner skill profile

**Role Research Brief**:
A source-linked synthesis of relevant company, team, domain, and likely interview context gathered outside the Job Snapshot, with facts kept distinct from model inferences.
_Avoid_: Job Snapshot, company truth, interview leak

**Bounded Research Run**:
A learner-initiated agent investigation with an explicit role-research goal, approved read-only tools, finite source and cost limits, complete traces, and citation requirements.
_Avoid_: Background crawler, unrestricted browsing, auto-application agent

**Job-grounded Interview Question**:
An interview-practice question justified by evidence in a Job Snapshot, its Job Capability Map, and optionally a Role Research Brief; it is not claimed to be an employer's actual interview question.
_Avoid_: Real interview question, company interview question

**Common Question**:
An app-authored interview-practice question served with every existing Question Set, independent of the Job Snapshot and never presented as an employer's actual question or supported by job capability evidence. Its practice history stays under the selected job.
_Avoid_: Fixed JD question, employer interview question

**Question Category**:
One of four MVP interview intents: role fit and motivation, experience and project depth, behavioral and situational judgment, or technical communication.
_Avoid_: Difficulty, topic tag, interview stage

**Question Set**:
A reviewable collection of Job-grounded Interview Questions generated for one Job Snapshot, served alongside app-authored Common Questions, with capability coverage and practice history preserved across sessions.
_Avoid_: Random prompt, live question stream, generic question bank

**Recommended Question（推薦練習題）**:
A Job-grounded Interview Question selected from a Question Set as a suggested next practice based on coverage and learning needs; the learner remains free to choose another question.
_Avoid_: Predicted employer question, mandatory question, new question generation

**Evaluation Case**:
A fixed test fixture containing job context, optional answer input, and expected constraints used to detect regressions in analysis, question generation, feedback, or workflow behavior.
_Avoid_: Practice Record, learner score, demo prompt

**Evaluation Suite**:
The versioned collection of Evaluation Cases and their rule-based, human-labelled, and optional model-judged results used to assess system reliability.
_Avoid_: Learner progress, benchmark claim, production analytics

## Personalized Practice Vocabulary

**Practice Resume（練習履歷）**:
The learner-provided resume selected as personal background for interview practice; its contents are learner-supplied statements, not independently verified accomplishments.
_Avoid_: Verified experience, inferred biography

**JD-only Questioning（僅依職缺出題）**:
Interview practice questions grounded in the selected job description without using a learner resume.
_Avoid_: Generic questions, resume-required practice

**Resume-and-JD Questioning（履歷與職缺共同出題）**:
Interview practice questions grounded in both the selected job description and the learner's Practice Resume, connecting job requirements to stated background without inventing missing experience.
_Avoid_: Resume-only questioning, employer's actual questions

**English Assistance（英文協助）**:
An on-demand English expression of the learner's supplied ideas or a rewrite of a submitted answer, with a Chinese explanation and no invented personal facts; it is distinct from the learner's Answer Attempts.
_Avoid_: Learner answer, verified accomplishments, automatic improvement

**Illustrative Answer（示範回答）**:
An on-demand, explicitly hypothetical English answer that models concrete structure and reasoning for a Job-grounded Interview Question so a stuck learner has something to adapt; it never presents invented metrics, employers, ownership or outcomes as real, is always shown with an application-fixed hypothetical-replace-with-your-own-experience caveat, is not an Answer Attempt, and is never reused as the learner's history. It is distinct from English Assistance (which expresses the learner's own supplied ideas).
_Avoid_: Sample answer, model answer, the learner's answer, verified experience

**Follow-up Question（追問題）**:
A question that probes the learner's preceding answer within the same interview topic; each main question permits at most two optional follow-ups, each with its own answer and feedback.
_Avoid_: Answer revision, unrelated next question

**Key-Sentence Correction（關鍵句修正）**:
At most two necessary sentence-level English corrections offered after a formal Feedback Report, each quoting one of the learner's own sentences verbatim and pairing it with a fact-preserving rewrite and a Traditional Chinese reason; it preserves the original facts, uncertainty, limitations, and missing experience, is stored apart from Answer Attempts, and shows nothing when no correction is warranted.
_Avoid_: Rewritten answer, English Assistance, invented experience, grammar score

**Short Mock Session（三題短場模擬）**:
A single-sitting run of the self-introduction Common Question and two Job-grounded Interview Questions from one Job Snapshot and its frozen resume version, answered without intervening feedback or coaching and assessed once at the end. A question may be skipped, and a skipped question is recorded as skipped rather than assessed. It is not a Practice Loop, never produces a Focus Point, and never alters a Practice Record.
_Avoid_: Practice Loop, real interview, timed exam

**Session Summary（整場回饋）**:
The single overall strength and single overall priority improvement produced for one completed Short Mock Session, each quoting one of the learner's own session answers verbatim. It does not replace per-question Feedback Reports and produces no score, grade or hiring verdict; a session in which every question was skipped yields an explicit nothing-to-assess state rather than an invented summary.
_Avoid_: Overall score, interview verdict, pass/fail

**Focus Point Continuation（重點延續練習）**:
A new Practice Loop started from a completed Practice Record's Focus Point under the same Job Snapshot and frozen resume version, presenting a fresh same-job scenario question while preserving the source record; its completion shows evidence-grounded progress without claiming improvement.
_Avoid_: Editing the earlier record, a new job, a learner-managed skills list
