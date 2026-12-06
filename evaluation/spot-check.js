// Sampled calibration: the owner's blind spot-check of the grader's ratings on the saved
// 3.3 suite run. `freeze` fixes the review set from the saved files before the owner sees
// any grader value; `sheet` renders the blind sheet the owner rates from; `record` stores
// the owner's verdicts as their own human-attributed artifact; `score` checks the freeze and
// computes the three figures. Each reads its inputs only, makes no model call and writes no
// ledger.
import {createHash, randomUUID} from 'node:crypto';
import {realpathSync} from 'node:fs';
import {access, link, mkdir, readFile, rename, rm, unlink, writeFile} from 'node:fs/promises';
import {basename, dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {dimensions} from '../src/domain.js';
import {median} from '../src/grading.js';
import {feedbackContract} from '../src/model-contracts.js';
import {writeJsonAtomic} from './checkpoints.js';

const project = join(import.meta.dirname, '..');

// The six read-only inputs, keyed by their path in the repository. Their SHA-256
// checksums are recorded in the frozen review set.
export const inputPaths = Object.fromEntries([
  'evaluation/results/codex-v3-3.json',
  'evaluation/results/codex-v3-3-reviewed.json',
  'evaluation/v3-3/human-labels.json',
  'evaluation/v1/manifest.json',
  'src/grading.js',
  'src/model-contracts.js'
].map(path => [path, join(project, path)]));

export const DEFAULT_SEED = 'sampled-calibration-v1';
export const DEFAULT_SAMPLE_SIZE = 15;
export const MAX_SAMPLE_SIZE = 20;

const usage = [
  'Usage: node evaluation/spot-check.js freeze --run <id> [--sample-size K] [--seed S] [--output-root DIR]',
  '       node evaluation/spot-check.js sheet --run <id> [--output-root DIR]',
  '       node evaluation/spot-check.js record --run <id> --verdicts <path> [--output-root DIR]',
  '       node evaluation/spot-check.js score --run <id> [--output-root DIR]'
].join('\n');
const sha256 = data => createHash('sha256').update(data).digest('hex');

// A refusal: it names the file, a known item ID or a case ID of the safe shape (see
// isSafeCaseId) and the check, never any content. Each command prints it after its own
// prefix, such as `Score refused: `.
class Refused extends Error {}

// Parses a spot-check file that must hold a JSON object. The parser's message quotes the
// file, so a refusal names only the file and the check.
function parseJsonObject(bytes, name) {
  let value;
  try { value = JSON.parse(bytes.toString('utf8')); } catch (error) {
    if (error instanceof SyntaxError) throw new Refused(`${name} is not valid JSON`);
    throw error;
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Refused(`${name} must hold a JSON object`);
  return value;
}

// The line freeze writes to `review-set.sha256`, pinning the review set it froze.
const pinLine = checksum => `${checksum}  review-set.json\n`;

// Reads a run's frozen review set and checks it against the pin freeze wrote beside it.
// The pin detects an accidental or later edit of review-set.json; it is not an external
// anchor, so an edit that rewrites both files is not detected. A pin that is not exactly the
// line freeze writes is refused as malformed, apart from one that names another checksum.
async function readReviewSet(runDirectory, run) {
  const file = join(runDirectory, 'review-set.json');
  // A directory, or a path through a file, is not a review set or a pin.
  const unreadable = (error, name) => {
    if (['EISDIR', 'ENOTDIR'].includes(error.code)) throw new Refused(`${name} cannot be read as a file`);
    throw error;
  };
  let reviewSetBytes, pin;
  try { reviewSetBytes = await readFile(file); } catch (error) {
    if (error.code === 'ENOENT') throw new Refused(`the run has no review set: ${file}; run freeze first`);
    unreadable(error, 'review-set.json');
  }
  try { pin = await readFile(join(runDirectory, 'review-set.sha256'), 'utf8'); } catch (error) {
    if (error.code === 'ENOENT') throw new Refused(`review-set.sha256 is missing from ${runDirectory}, so review-set.json cannot be checked against its freeze`);
    unreadable(error, 'review-set.sha256');
  }
  if (!/^[0-9a-f]{64} {2}review-set\.json\n$/.test(pin)) throw new Refused('review-set.sha256 is malformed; it must be the one line freeze wrote: 64 lowercase hex characters, two spaces, review-set.json and a newline');
  if (pin !== pinLine(sha256(reviewSetBytes))) throw new Refused('review-set.json does not match the SHA-256 in review-set.sha256; it has changed since the freeze');
  const reviewSet = parseJsonObject(reviewSetBytes, 'review-set.json');
  checkReviewSetShape(reviewSet, run);
  return {reviewSetBytes, reviewSet};
}

// The fields of review-set.json that sheet, record and score read, in the shape freeze
// writes them, for the run named by --run. A refusal names the file and the field, never its
// content.
function checkReviewSetShape(reviewSet, run) {
  const refused = check => { throw new Refused(`review-set.json ${check}`); };
  if (reviewSet.run !== run) refused(`run must be "${run}", the run named by --run`);
  if (!Number.isInteger(reviewSet.sampleSize) || reviewSet.sampleSize < 1 || reviewSet.sampleSize > MAX_SAMPLE_SIZE) refused(`sampleSize must be an integer from 1 to ${MAX_SAMPLE_SIZE}`);
  const isCell = cell => isObject(cell) && typeof cell.id === 'string' && typeof cell.caseId === 'string'
    && dimensions.includes(cell.dimension) && (cell.group === null || isReviewed(cell));
  if (!Array.isArray(reviewSet.cells) || !reviewSet.cells.every(isCell))
    refused('cells must be a list of cells, each with a string id and caseId, a known dimension and a group of "disagreement", "agreement" or null');
  const {questions} = reviewSet;
  const hasQuestion = caseId => Object.hasOwn(questions, caseId) && isObject(questions[caseId])
    && typeof questions[caseId].text === 'string' && typeof questions[caseId].meaningZh === 'string';
  if (!isObject(questions) || !reviewSet.cells.every(cell => hasQuestion(cell.caseId)))
    refused('questions must be an object giving a text and a meaningZh for the case of every cell');
  if (typeof reviewSet.seed !== 'string') refused('seed must be a string');
  if (!isIsoTime(reviewSet.frozenAt)) refused('frozenAt must be an ISO time');
  if (!isObject(reviewSet.inputChecksums)) refused('inputChecksums must be an object');
}

function parseOptions(args, allowed) {
  const options = {run: null, sampleSize: DEFAULT_SAMPLE_SIZE, seed: DEFAULT_SEED, outputRoot: join(project, '.workspace', 'spot-check')};
  for (let index = 0; index < args.length; index++) {
    const name = args[index];
    if (!allowed.includes(name)) throw Error(`Unknown option ${name}. ${usage}`);
    const value = args[++index];
    if (!value || value.startsWith('--')) throw Error(`${name} requires a value`);
    if (name === '--run') options.run = value;
    else if (name === '--seed') options.seed = value;
    else if (name === '--output-root') options.outputRoot = resolve(value);
    else if (name === '--verdicts') options.verdicts = resolve(value);
    // Plain decimal digits only: Number() would also read 1e1, 0x0f, 5.0, +5 or ' 5 '.
    else options.sampleSize = /^[0-9]+$/.test(value) ? Number(value) : NaN;
  }
  if (!options.run) throw Error(`--run is required. ${usage}`);
  // A run id names one directory directly under the output root.
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(options.run)) throw Error('--run requires letters, digits, dots, underscores or hyphens, starting with a letter or digit');
  return options;
}

function freezeOptions(args) {
  const options = parseOptions(args, ['--run', '--sample-size', '--seed', '--output-root']);
  if (!Number.isInteger(options.sampleSize) || options.sampleSize < 1 || options.sampleSize > MAX_SAMPLE_SIZE) throw Error(`--sample-size requires an integer from 1 to ${MAX_SAMPLE_SIZE}`);
  return options;
}

const isLevel = value => Number.isInteger(value) && value >= 1 && value <= 4;
const isText = value => typeof value === 'string' && value.trim().length > 0;
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isListOfObjects = value => Array.isArray(value) && value.every(isObject);

// A case ID is printed only in the shape of the real ones, lowercase words of letters and
// digits joined by hyphens (such as ai-technical-communication), at most 64 characters.
// Any other ID is the file's own text, so the case is named by its position instead.
const isSafeCaseId = id => typeof id === 'string' && id.length <= 64 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id);
const caseName = (id, index) => isSafeCaseId(id) ? id : `at position ${index + 1}`;

// The manifest's cases, refused unless they are a list of objects, each with a string id
// and a transcript that is not empty or only white space, since the sheet is rated from it,
// and no ID is given twice. A refusal names the file, the check and the case.
function manifestCases(manifest) {
  const refused = check => { throw new Refused(`evaluation/v1/manifest.json ${check}`); };
  if (!Array.isArray(manifest.cases)) refused('cases must be a list');
  const seen = new Set();
  for (const [index, item] of manifest.cases.entries()) {
    if (!isObject(item) || !isText(item.id) || typeof item.transcript !== 'string') refused(`case at position ${index + 1} must be an object with a nonempty string id and a string transcript`);
    if (!isText(item.transcript)) refused(`case ${caseName(item.id, index)} has an empty transcript, so the sheet cannot be rated from it`);
    if (seen.has(item.id)) refused(`case ${caseName(item.id, index)} appears more than once`);
    seen.add(item.id);
  }
  return manifest.cases;
}

// One cell per case and dimension, in manifest case order. A cell disagrees when any of
// its three repeat levels falls outside the approved AI range (containment, as in the
// label gate); its grader value is the median of the three repeats.
// Refuses, naming the case and the check but never any content, unless each case has
// exactly repeats 1, 2 and 3, every level is an integer from 1 to 4, and the case has one
// approved label whose range per dimension is two integers from 1 to 4, minimum first.
// It also refuses unless the three repeats share one question with nonempty English text
// and Chinese meaning, which the sheet shows. Inputs of the wrong structure are refused
// first, naming the file.
function buildCells({manifest, results, labels}) {
  const cases = manifestCases(manifest);
  if (!isListOfObjects(results.results)) throw new Refused('evaluation/results/codex-v3-3.json results must be a list of objects');
  if (!isListOfObjects(labels.labels)) throw new Refused('evaluation/v3-3/human-labels.json labels must be a list of objects');
  // No prototype, so every case ID, __proto__ included, is stored as the map's own key.
  const cells = [], questions = Object.create(null);
  for (const [index, {id: caseId}] of cases.entries()) {
    const invalid = check => { throw new Refused(`Case ${caseName(caseId, index)}: ${check}`); };
    const repeats = results.results.filter(result => result.caseId === caseId).sort((a, b) => a.repeat - b.repeat);
    if (JSON.stringify(repeats.map(result => result.repeat)) !== '[1,2,3]') invalid('results must hold exactly repeats 1, 2 and 3');
    const asked = repeats.map(({question}) => JSON.stringify([question?.text, question?.meaningZh]));
    if (!repeats.every(({question}) => isText(question?.text) && isText(question?.meaningZh)) || new Set(asked).size !== 1)
      invalid('the three repeats must share one question with nonempty text and meaningZh');
    questions[caseId] = {text: repeats[0].question.text, meaningZh: repeats[0].question.meaningZh};
    for (const result of repeats) for (const dimension of dimensions)
      if (!isLevel(result.feedback?.ratings?.[dimension]?.level)) invalid(`repeat ${result.repeat} ${dimension} level must be an integer from 1 to 4`);
    const matches = labels.labels.filter(item => item.caseId === caseId), label = matches[0];
    if (matches.length !== 1) invalid('labels must hold exactly one label');
    if (label.status !== 'approved') invalid('label is not approved');
    for (const dimension of dimensions) {
      const range = label.ranges?.[dimension];
      if (!Array.isArray(range) || range.length !== 2 || !range.every(isLevel) || range[0] > range[1]) invalid(`${dimension} range must be two integers from 1 to 4, minimum first`);
    }
    for (const dimension of dimensions) {
      const levels = repeats.map(result => result.feedback.ratings[dimension].level);
      const aiRange = label.ranges[dimension], [minimum, maximum] = aiRange;
      const disagreement = levels.some(level => level < minimum || level > maximum);
      cells.push({id: `${caseId}/${dimension}`, caseId, dimension, levels, graderMedian: median(levels), aiRange: [...aiRange], disagreement});
    }
  }
  return {cells, questions};
}

// Every disagreeing cell, plus the first K agreeing cells after sorting their IDs by the
// SHA-256 of `<seed>:<cellId>`. A reviewed cell's group names its stratum: 'disagreement',
// or 'agreement' for a sampled agreeing cell; an unreviewed cell's group is null.
function selectReviewSet(cells, {seed, sampleSize}) {
  const sampled = new Set(cells.filter(cell => !cell.disagreement)
    .map(cell => ({id: cell.id, key: sha256(`${seed}:${cell.id}`)}))
    .sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
    .slice(0, sampleSize).map(item => item.id));
  return cells.map(cell => ({...cell, group: cell.disagreement ? 'disagreement' : sampled.has(cell.id) ? 'agreement' : null}));
}
const isReviewed = cell => cell?.group === 'disagreement' || cell?.group === 'agreement';

// Runs `freeze` with its command-line arguments and returns the exit code. Tests may
// supply other input files; the output goes under --output-root (default
// .workspace/spot-check/).
export async function freeze(args, {inputs = inputPaths, now = () => new Date(), stdout = process.stdout, stderr = process.stderr} = {}) {
  const refuse = message => { stderr.write(`${message}\n`); return 1; };
  let options;
  try { options = freezeOptions(args); } catch (error) { return refuse(error.message); }

  const raw = {}, checksums = {};
  for (const [name, path] of Object.entries(inputs)) {
    raw[name] = await readFile(path);
    checksums[name] = sha256(raw[name]);
  }
  const json = name => parseJsonObject(raw[name], name);
  let built;
  try {
    built = buildCells({
      manifest: json('evaluation/v1/manifest.json'),
      results: json('evaluation/results/codex-v3-3.json'),
      labels: json('evaluation/v3-3/human-labels.json')
    });
    // Score reads figure 1 from this file, so a labelGate it would refuse is refused now.
    storedLabelGate(json('evaluation/results/codex-v3-3-reviewed.json'));
  } catch (error) {
    if (error instanceof Refused) return refuse(`Spot-check inputs refused: ${error.message}`);
    throw error;
  }
  const cells = selectReviewSet(built.cells, options);
  // Each reviewed cell needs its own item ID on the sheet and in the verdicts.
  const itemIds = cells.filter(isReviewed).map(cell => itemId(options.seed, cell.id));
  if (new Set(itemIds).size !== itemIds.length) return refuse('This --seed gives two reviewed cells the same item ID; choose another --seed');
  const counts = {
    cells: cells.length,
    disagreeing: cells.filter(cell => cell.disagreement).length,
    agreeing: cells.filter(cell => !cell.disagreement).length,
    reviewed: cells.filter(isReviewed).length
  };

  const runDirectory = join(options.outputRoot, options.run), reviewSetFile = join(runDirectory, 'review-set.json');
  const pinFile = join(runDirectory, 'review-set.sha256');
  // A frozen review set is never overwritten: creating the run directory fails if it exists.
  await mkdir(options.outputRoot, {recursive: true});
  try { await mkdir(runDirectory); } catch (error) {
    if (error.code === 'EEXIST') return refuse(`Spot-check run already exists: ${runDirectory}; choose a new --run id`);
    throw error;
  }
  let reviewSetSha256;
  try {
    await writeJsonAtomic(reviewSetFile, {schemaVersion: 1, run: options.run, seed: options.seed, sampleSize: options.sampleSize, inputChecksums: checksums, counts, questions: built.questions, cells, frozenAt: now().toISOString()});
    // The pin: the SHA-256 of the bytes written, in the line format of `shasum -a 256`.
    reviewSetSha256 = sha256(await readFile(reviewSetFile));
    await writeTextAtomic(pinFile, pinLine(reviewSetSha256));
  } catch (error) {
    // This call created the run directory, so removing it leaves the run id free again.
    await rm(runDirectory, {recursive: true, force: true});
    throw error;
  }
  // K is kept as asked, so score rebuilds the same sample; the number drawn is printed beside it.
  const sampledAgreeing = counts.reviewed - counts.disagreeing;
  if (sampledAgreeing < options.sampleSize) stderr.write(`--sample-size ${options.sampleSize} is larger than the ${counts.agreeing} agreeing cells; all ${sampledAgreeing} are sampled\n`);
  stdout.write(`${JSON.stringify({run: options.run, seed: options.seed, sampleSize: options.sampleSize, sampledAgreeing, counts, reviewSet: reviewSetFile, reviewSetSha256}, null, 2)}\n`);
  return 0;
}

// The sheet's sections, in order, with each dimension's name in the feedback contract.
const sheetSections = [
  ['structure', 'Structure'],
  ['relevance', 'Relevance'],
  ['support', 'Support'],
  ['englishExpression', 'English expression']
];

// The four level anchors of a dimension, each copied verbatim from the contract sentence
// `<Name>: 4 ...; 3 ...; 2 ...; 1 ....`. Each anchor runs up to the next level's `; <level> `,
// and the last one up to the full stop that ends the sentence: one followed by a space and a
// capital letter, or by the end of the contract. So a full stop inside an anchor ("e.g. a
// list", "2.5") or a "; " not followed by the next level does not split it. Refuses when the
// sentence is missing or given twice, a level is missing, or an anchor would run past the
// end of its sentence.
const sentenceEnd = /\.(?=\s+[A-Z]|\s*$)/;
function contractAnchors(contract, name) {
  const refused = () => { throw new Refused(`the feedback contract has no single, complete set of four level anchors for ${name}`); };
  const opening = `${name}: 4 `, start = contract.indexOf(opening);
  if (start < 0 || contract.includes(opening, start + 1)) refused();
  const anchors = [];
  let from = start + name.length + 2;
  for (const level of [3, 2, 1]) {
    const next = contract.indexOf(`; ${level} `, from);
    if (next < 0) refused();
    anchors.push(contract.slice(from, next));
    from = next + 2;
  }
  const end = sentenceEnd.exec(contract.slice(from));
  if (!end) refused();
  anchors.push(contract.slice(from, from + end.index));
  if (anchors.some(anchor => sentenceEnd.test(anchor) || anchor.trim().length < 3)) refused();
  return anchors;
}

// Writes a text file, the sheet or the pin, through a temporary sibling and a rename, so a
// reader never sees it half-written. A failed write removes its temporary file, as
// writeJsonAtomic does.
async function writeTextAtomic(path, text) {
  const temporary = join(dirname(path), `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, text, {flag: 'wx', mode: 0o600});
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(cleanup => { if (cleanup.code !== 'ENOENT') throw cleanup; });
    throw error;
  }
}

// An item's opaque ID: the first 8 hex characters of the SHA-256 of `<seed>:item:<cellId>`.
const itemId = (seed, cellId) => sha256(`${seed}:item:${cellId}`).slice(0, 8);

// Renders the blind sheet and the verdict template from the frozen review set, the
// manifest's transcripts and the contract's anchors. Neither shows a grader level, reason
// or quote, an AI range, a group or a count. Items are ordered by section, then item ID.
function renderSheet({reviewSet, reviewSetBytes, manifest, contract}) {
  const transcripts = new Map(manifestCases(manifest).map(item => [item.id, item.transcript]));
  const reviewed = reviewSet.cells.filter(isReviewed)
    .map(cell => ({...cell, itemId: itemId(reviewSet.seed, cell.id)}));
  const orphan = reviewed.find(cell => !transcripts.has(cell.caseId));
  if (orphan) throw new Refused(`review-set.json cell with item ID ${orphan.itemId} names a case missing from evaluation/v1/manifest.json`);
  const lines = [
    '# Blind spot-check sheet',
    '',
    `Run: ${reviewSet.run}`,
    '',
    'Enter one level from 1 to 4 for each item, using the four level anchors and the transcript. Rate only the dimension named in the item.',
    '',
    `Then fill in a copy of \`verdict-template.json\`: set each \`level\` in the entry with the same item ID, and set \`recordedAt\` to the time you finished, as an ISO time such as 2026-12-05T09:30:00Z. ${zoneHint}. Store the copy with:`,
    '',
    `    node evaluation/spot-check.js record --run ${reviewSet.run} --verdicts <your copy>`,
    ''
  ];
  const order = [];
  for (const [dimension, name] of sheetSections) {
    const anchors = contractAnchors(contract, name);
    lines.push(`## ${name}`, '');
    for (const cell of reviewed.filter(item => item.dimension === dimension).sort((a, b) => a.itemId < b.itemId ? -1 : a.itemId > b.itemId ? 1 : 0)) {
      const question = reviewSet.questions[cell.caseId];
      const transcript = transcripts.get(cell.caseId);
      order.push(cell.itemId);
      lines.push(
        `### Item ${cell.itemId}`, '',
        `Question: ${question.text}`, '',
        `Question meaning (Traditional Chinese): ${question.meaningZh}`, '',
        'Transcript:', '',
        ...transcript.split('\n').map(line => `> ${line}`), '',
        `Dimension: ${name}`, '',
        'Level anchors:', '',
        ...anchors.map(anchor => `- ${anchor}`), '',
        'Level (1 to 4): ____', ''
      );
    }
  }
  const template = {run: reviewSet.run, freezeChecksum: sha256(reviewSetBytes), recordedAt: null, verdicts: order.map(id => ({itemId: id, level: null}))};
  return {sheet: lines.join('\n'), template};
}

// Runs `sheet` with its command-line arguments and returns the exit code. It refuses when
// the run has no review set, when the manifest or contract no longer matches the checksums
// frozen with it, when owner verdicts exist for the run, when the manifest cannot give each
// reviewed cell's transcript, or when a dimension's anchors cannot be read from the feedback
// contract. Tests may supply another contract text.
export async function sheet(args, {inputs = inputPaths, contract = feedbackContract, stdout = process.stdout, stderr = process.stderr} = {}) {
  const refuse = message => { stderr.write(`${message}\n`); return 1; };
  let options;
  try { options = parseOptions(args, ['--run', '--output-root']); } catch (error) { return refuse(error.message); }
  const runDirectory = join(options.outputRoot, options.run);
  const sheetFile = join(runDirectory, 'sheet.md'), templateFile = join(runDirectory, 'verdict-template.json');
  const verdictsFile = join(runDirectory, 'owner-verdicts.json');

  // Once the owner's verdicts are recorded, the sheet they were rated from is never replaced.
  try {
    await access(verdictsFile);
    return refuse(`Owner verdicts already exist for this run: ${verdictsFile}; the sheet is not rendered again`);
  // A run path that is a file holds no verdicts; reading the review set refuses it below.
  } catch (error) { if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error; }

  let reviewSet, reviewSetBytes;
  try { ({reviewSet, reviewSetBytes} = await readReviewSet(runDirectory, options.run)); } catch (error) {
    if (error instanceof Refused) return refuse(`Sheet refused: ${error.message}`);
    throw error;
  }
  const raw = {};
  for (const name of ['evaluation/v1/manifest.json', 'src/model-contracts.js']) {
    raw[name] = await readFile(inputs[name]);
    if (sha256(raw[name]) !== reviewSet.inputChecksums[name]) return refuse(`Sheet refused: ${name} has changed since the freeze; the sheet must show what the freeze saw`);
  }
  let rendered;
  try { rendered = renderSheet({reviewSet, reviewSetBytes, manifest: parseJsonObject(raw['evaluation/v1/manifest.json'], 'evaluation/v1/manifest.json'), contract}); } catch (error) {
    if (error instanceof Refused) return refuse(`Sheet refused: ${error.message}`);
    throw error;
  }
  const {sheet: text, template} = rendered;
  await writeTextAtomic(sheetFile, text);
  await writeJsonAtomic(templateFile, template);
  stdout.write(`${JSON.stringify({run: options.run, sheet: sheetFile, verdictTemplate: templateFile}, null, 2)}\n`);
  return 0;
}

// Writes a new file through a complete temporary sibling and a hard link, which fails if
// the file already exists, so an existing file is never replaced. Returns false then.
async function writeTextOnce(path, text) {
  const temporary = join(dirname(path), `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);
  await writeFile(temporary, text, {flag: 'wx', mode: 0o600});
  try { await link(temporary, path); return true; } catch (error) {
    if (error.code === 'EEXIST') return false;
    throw error;
  } finally { await unlink(temporary); }
}

// The fields of verdict-template.json, the only ones the owner's filled verdict file may hold.
const verdictFileKeys = ['run', 'freezeChecksum', 'recordedAt', 'verdicts'];

// recordedAt is compared with the current time as an instant, so a local clock time typed
// with Z lands hours away; the sheet and each recordedAt time refusal say so.
const zoneHint = 'Z means UTC, so a local time needs its offset, such as 2026-12-05T17:30:00+08:00';

// An ISO 8601 time with seconds and a time zone, on a real calendar date, with hours from 00
// to 23 and minutes and seconds from 00 to 59.
function isIsoTime(value) {
  const match = typeof value === 'string' && /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!match || !Number.isFinite(Date.parse(value))) return false;
  const [year, month, day] = match.slice(1, 4).map(Number);
  return month >= 1 && month <= 12 && day >= 1 && day <= new Date(Date.UTC(year, month, 0)).getUTCDate();
}

// Checks the owner's filled verdict file: the template's shape, for this run, bound to the
// current review set by its SHA-256, recorded after the freeze and not after `now`, and then
// each entry, so it holds exactly one `{itemId, level}` entry per reviewed cell with an
// integer level from 1 to 4. A refusal names the check and an item ID only when it is one of
// this run's, otherwise the entry's position; it never shows a level, a case, an unknown
// field's name or any other text the owner typed.
function checkVerdicts(filled, {reviewSet, reviewSetBytes, run, now}) {
  const invalid = check => { throw new Refused(check); };
  if (filled === null || typeof filled !== 'object' || Array.isArray(filled)) invalid('the verdict file must be an object shaped like verdict-template.json');
  const unknownKey = Object.keys(filled).find(key => !verdictFileKeys.includes(key));
  if (unknownKey !== undefined) invalid('the verdict file has an unknown field; keep only the fields of verdict-template.json');
  if (filled.run !== run) invalid(`run must be "${run}", the run named by --run`);
  if (filled.freezeChecksum !== sha256(reviewSetBytes)) invalid('freezeChecksum does not match the current review-set.json; fill in the verdict-template.json rendered from this freeze');
  if (filled.recordedAt === null || filled.recordedAt === undefined) invalid(`recordedAt is blank; fill in the time you recorded the levels, as an ISO time such as 2026-12-05T09:30:00Z; ${zoneHint}`);
  if (!isIsoTime(filled.recordedAt)) invalid(`recordedAt must be an ISO time with seconds and a time zone, such as 2026-12-05T09:30:00Z; ${zoneHint}`);
  if (!(Date.parse(filled.recordedAt) > Date.parse(reviewSet.frozenAt))) invalid('recordedAt must be later than the freeze time');
  if (Date.parse(filled.recordedAt) > now.getTime()) invalid(`recordedAt must not be later than the current time; ${zoneHint}`);
  if (!Array.isArray(filled.verdicts)) invalid('verdicts must be a list of {itemId, level} entries');
  checkVerdictEntries(filled.verdicts, reviewSet.cells.filter(isReviewed).map(cell => itemId(reviewSet.seed, cell.id)), invalid);
}

// Checks verdict entries against the item IDs of the reviewed cells: each entry is exactly
// `{itemId, level}` with one of those IDs, given once, with an integer level from 1 to 4, and
// every item has one. `invalid(check)` refuses.
function checkVerdictEntries(entries, expected, invalid) {
  const known = new Set(expected), seen = new Set();
  for (const [index, entry] of entries.entries()) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) invalid(`entry ${index + 1} must be an object with itemId and level`);
    if (typeof entry.itemId !== 'string') invalid(`entry ${index + 1} itemId must be a string`);
    // An ID not in this run is the owner's text, so the entry is named by its position.
    if (!known.has(entry.itemId)) invalid(`entry ${index + 1} itemId is not in this run's review set`);
    const id = entry.itemId;
    if (Object.keys(entry).some(key => key !== 'itemId' && key !== 'level')) invalid(`item ${id} has an unknown field; keep only itemId and level`);
    if (seen.has(id)) invalid(`item ${id} appears more than once`);
    seen.add(id);
    if (!isLevel(entry.level)) invalid(entry.level === null || entry.level === undefined
      ? `item ${id} has no level; set it to an integer from 1 to 4`
      : `item ${id} level must be an integer from 1 to 4`);
  }
  const missing = expected.find(id => !seen.has(id));
  if (missing !== undefined) invalid(`item ${missing} is missing and has no verdict; give every item on the sheet exactly one level`);
}

// Runs `record` with its command-line arguments and returns the exit code. It reads only
// the run's `review-set.json`, its pin and the owner's filled verdict file, and writes
// `owner-verdicts.json` beside the review set. It never reads or writes the AI label file,
// the results or the checkpoints.
export async function record(args, {now = () => new Date(), stdout = process.stdout, stderr = process.stderr} = {}) {
  const refuse = message => { stderr.write(`${message}\n`); return 1; };
  let options;
  try {
    options = parseOptions(args, ['--run', '--verdicts', '--output-root']);
    if (!options.verdicts) throw Error(`--verdicts is required. ${usage}`);
  } catch (error) { return refuse(error.message); }
  const runDirectory = join(options.outputRoot, options.run);
  const verdictsFile = join(runDirectory, 'owner-verdicts.json');

  // The owner's verdicts for a run are recorded once and never replaced.
  const alreadyRecorded = () => refuse(`Owner verdicts are already recorded for this run: ${verdictsFile}; they are never replaced`);
  // A run path that is a file holds no verdicts; reading the review set refuses it below.
  try { await access(verdictsFile); return alreadyRecorded(); } catch (error) { if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error; }

  let reviewSet, reviewSetBytes;
  try { ({reviewSet, reviewSetBytes} = await readReviewSet(runDirectory, options.run)); } catch (error) {
    if (error instanceof Refused) return refuse(`Record refused: ${error.message}`);
    throw error;
  }
  let filled;
  try { filled = JSON.parse(await readFile(options.verdicts, 'utf8')); } catch (error) {
    if (error.code === 'ENOENT') return refuse(`Verdict file not found: ${options.verdicts}`);
    // A directory, an unreadable file or a path through a file is not a verdict file.
    if (['EISDIR', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) return refuse(`Verdicts refused: ${options.verdicts} cannot be read as a file`);
    // The parser's message quotes the file, so it is not shown.
    if (error instanceof SyntaxError) return refuse(`Verdicts refused: ${options.verdicts} is not valid JSON`);
    throw error;
  }
  try { checkVerdicts(filled, {reviewSet, reviewSetBytes, run: options.run, now: now()}); } catch (error) {
    if (error instanceof Refused) return refuse(`Verdicts refused: ${error.message}`);
    throw error;
  }
  const artifact = {
    schemaVersion: 1,
    run: options.run,
    reviewerType: 'human',
    reviewer: 'owner',
    freezeChecksum: sha256(reviewSetBytes),
    recordedAt: filled.recordedAt,
    verdicts: filled.verdicts.map(({itemId: id, level}) => ({itemId: id, level}))
  };
  const data = `${JSON.stringify(artifact, null, 2)}\n`;
  if (!await writeTextOnce(verdictsFile, data)) return alreadyRecorded();
  stdout.write(`${JSON.stringify({run: options.run, ownerVerdicts: verdictsFile, sha256: sha256(data)}, null, 2)}\n`);
  return 0;
}

// Figure 1, read as stored from `labelGate`: the outputs compared minus the failing entries,
// each entry naming one distinct output. It is never recomputed.
function storedLabelGate(reviewed) {
  const refused = check => { throw new Refused(`evaluation/results/codex-v3-3-reviewed.json labelGate ${check}`); };
  const gate = reviewed?.labelGate;
  if (gate === null || typeof gate !== 'object' || Array.isArray(gate)) refused('is missing');
  if (!Number.isInteger(gate.comparedOutputs) || gate.comparedOutputs < 1) refused('comparedOutputs must be a positive integer');
  if (!Array.isArray(gate.comparisonFailures)) refused('comparisonFailures must be a list');
  const outputs = gate.comparisonFailures.map(entry => entry !== null && typeof entry === 'object' && typeof entry.caseId === 'string' && Number.isInteger(entry.repeat) ? `${entry.caseId}#${entry.repeat}` : null);
  if (outputs.includes(null)) refused('comparisonFailures entries must each name a caseId and a repeat');
  if (new Set(outputs).size !== outputs.length) refused('comparisonFailures names one output more than once');
  if (outputs.length > gate.comparedOutputs) refused('lists more failing entries than outputs compared');
  return {comparedOutputs: gate.comparedOutputs, failingEntries: outputs.length, passingOutputs: gate.comparedOutputs - outputs.length};
}

// The fields record writes to owner-verdicts.json, and the only ones score accepts.
const ownerVerdictKeys = ['schemaVersion', 'run', 'reviewerType', 'reviewer', 'freezeChecksum', 'recordedAt', 'verdicts'];

// The checks run before any figure: the owner artifact holds exactly the fields record
// writes, is schema 1, human and the owner's, for this run and bound to the current review
// set; the six inputs match their frozen checksums; the cells, the
// disagreeing set and the sample recomputed from those inputs match the frozen ones; the
// verdicts were recorded after the freeze and not after the current time, one per reviewed
// cell; and n is not zero.
function checkFreeze({reviewSet, reviewSetBytes, verdicts, raw, json, run, now}) {
  const refused = check => { throw new Refused(check); };
  if (Object.keys(verdicts).some(key => !ownerVerdictKeys.includes(key))) refused('owner-verdicts.json has an unknown field; it holds only the fields record writes');
  if (verdicts.schemaVersion !== 1) refused('owner-verdicts.json schemaVersion must be 1');
  if (verdicts.reviewerType !== 'human') refused('owner-verdicts.json reviewerType must be "human"');
  if (verdicts.reviewer !== 'owner') refused('owner-verdicts.json reviewer must be "owner"');
  if (verdicts.run !== run) refused(`owner-verdicts.json run must be "${run}", the run named by --run`);
  if (verdicts.freezeChecksum !== sha256(reviewSetBytes)) refused('review-set.json no longer matches the freezeChecksum in owner-verdicts.json; it has changed since the verdicts were recorded');

  for (const name of Object.keys(inputPaths))
    if (sha256(raw[name]) !== reviewSet.inputChecksums?.[name]) refused(`${name} has changed since the freeze`);
  const inputs = {
    manifest: json('evaluation/v1/manifest.json'),
    results: json('evaluation/results/codex-v3-3.json'),
    labels: json('evaluation/v3-3/human-labels.json')
  };
  let cells;
  try { cells = selectReviewSet(buildCells(inputs).cells, reviewSet); } catch (error) {
    // The rebuild's message may name a case, so only the check is shown.
    if (error instanceof Refused) refused('the frozen inputs no longer build a review set; run freeze on them to see which check fails');
    throw error;
  }
  const frozen = Array.isArray(reviewSet.cells) ? reviewSet.cells : [];
  if (frozen.length !== cells.length) refused(`review-set.json holds ${frozen.length} cells but the inputs give ${cells.length}`);
  const fields = ['id', 'caseId', 'dimension', 'levels', 'graderMedian', 'aiRange', 'disagreement', 'group'];
  const shape = cell => JSON.stringify(fields.map(field => cell?.[field]));
  for (const [index, cell] of cells.entries())
    if (shape(frozen[index]) !== shape(cell)) refused(`review-set.json cell with item ID ${itemId(reviewSet.seed, cell.id)} differs from the cell recomputed from the inputs`);

  if (!isIsoTime(verdicts.recordedAt)) refused('owner-verdicts.json recordedAt must be an ISO time with seconds and a time zone');
  if (!(Date.parse(verdicts.recordedAt) > Date.parse(reviewSet.frozenAt))) refused('owner-verdicts.json recordedAt must be later than the freeze time');
  if (Date.parse(verdicts.recordedAt) > now.getTime()) refused(`owner-verdicts.json recordedAt must not be later than the current time; ${zoneHint}`);
  if (!Array.isArray(verdicts.verdicts)) refused('owner-verdicts.json verdicts must be a list');
  const expected = cells.filter(isReviewed).map(cell => itemId(reviewSet.seed, cell.id));
  checkVerdictEntries(verdicts.verdicts, expected, check => refused(`owner-verdicts.json ${check}`));
  if (expected.length === 0) refused('the review set has no reviewed cells, so n would be zero');
}

// Exact, within one (exact included) and off counts for one comparison. `distance` is 0 for
// exact, 1 for within one and not exact, and otherwise a signed number whose sign says which
// side is higher: positive when the machine value is above the owner's level.
function tally(entries) {
  const result = {n: entries.length, exact: 0, withinOneIncludingExact: 0, offHigher: 0, offLower: 0};
  for (const {distance} of entries) {
    if (distance === 0) result.exact++;
    if (Math.abs(distance) <= 1) result.withinOneIncludingExact++;
    else if (distance > 0) result.offHigher++;
    else result.offLower++;
  }
  return result;
}

// Figure 2: the grader median against the owner's level.
const graderDistance = (cell, owner) => cell.graderMedian - owner;
// Figure 3: the owner's level against the AI range [lo, hi]. Inside is exact; inside
// [lo - 1, hi + 1] is within one; below the widened range the AI range is higher.
function aiDistance(cell, owner) {
  const [low, high] = cell.aiRange;
  if (owner >= low && owner <= high) return 0;
  return owner < low ? low - owner : high - owner;
}

const pooledCovers = 'every disagreeing cell mixed with a seeded sample of agreeing cells; not an estimate for the whole suite';
const spotChecked = n => `human spot-checked on ${n} cells; 人工抽查 ${n} 格`;

function ownerFigure(label, reviewed, distance, offSide) {
  const entries = reviewed.map(({cell, owner}) => ({cell, distance: distance(cell, owner)}));
  const stratum = group => tally(entries.filter(entry => entry.cell.group === group));
  const byStratum = {disagreeing: stratum('disagreement'), sampledAgreeing: stratum('agreement')};
  return {
    label: `${label} (${spotChecked(reviewed.length)})`,
    unit: 'cell',
    n: reviewed.length,
    disagreeing: byStratum.disagreeing.n,
    sampledAgreeing: byStratum.sampledAgreeing.n,
    pooledCovers,
    withinOneIncludesExact: true,
    offHigherMeans: `${offSide} is higher than the owner's level, beyond one level`,
    offLowerMeans: `${offSide} is lower than the owner's level, beyond one level`,
    pooled: tally(entries),
    byStratum,
    byDimension: Object.fromEntries(sheetSections.map(([dimension]) => [dimension, tally(entries.filter(entry => entry.cell.dimension === dimension))]))
  };
}

function printFigures(figures) {
  const line = ({n, exact, withinOneIncludingExact, offHigher, offLower}, side) =>
    `exact ${exact} of ${n}; within one (exact included) ${withinOneIncludingExact} of ${n}; off, ${side} higher ${offHigher} of ${n}; off, ${side} lower ${offLower} of ${n}`;
  const {figure1} = figures;
  const lines = [
    `Spot-check figures for run ${figures.run}`, '',
    figure1.label,
    `  ${figure1.passingOutputs} of ${figure1.comparedOutputs} outputs pass (all four dimensions inside the AI-approved ranges): ${figure1.comparedOutputs} outputs compared minus ${figure1.failingEntries} failing entries in the stored labelGate; not recomputed`
  ];
  for (const [figure, side] of [[figures.figure2, 'grader'], [figures.figure3, 'AI range']]) {
    lines.push('', figure.label,
      `  Pooled over all ${figure.disagreeing} disagreeing cells and ${figure.sampledAgreeing} sampled agreeing cells; not an estimate for the whole suite: ${line(figure.pooled, side)}`,
      `  Disagreeing cells: ${line(figure.byStratum.disagreeing, side)}`,
      `  Sampled agreeing cells: ${line(figure.byStratum.sampledAgreeing, side)}`,
      ...sheetSections.map(([dimension, name]) => `  ${name}: ${line(figure.byDimension[dimension], side)}`));
  }
  lines.push('', 'Model agreement is not accuracy. One owner gave one reading of each cell. AI labels are not human judgement.');
  return `${lines.join('\n')}\n`;
}

// Runs `score` with its command-line arguments and returns the exit code. It reads the
// run's `review-set.json`, its pin, `owner-verdicts.json` and the six inputs, checks them against
// the freeze, and writes only `figures.json` beside them. A rerun on the same inputs rewrites
// the same bytes.
export async function score(args, {inputs = inputPaths, now = () => new Date(), stdout = process.stdout, stderr = process.stderr} = {}) {
  const refuse = message => { stderr.write(`${message}\n`); return 1; };
  let options;
  try { options = parseOptions(args, ['--run', '--output-root']); } catch (error) { return refuse(error.message); }
  const runDirectory = join(options.outputRoot, options.run);
  const verdictsFile = join(runDirectory, 'owner-verdicts.json');
  const figuresFile = join(runDirectory, 'figures.json');

  const readRunFile = async (file, missing) => {
    try { return await readFile(file); } catch (error) {
      if (error.code === 'ENOENT') throw new Refused(missing);
      if (['EISDIR', 'ENOTDIR'].includes(error.code)) throw new Refused(`${basename(file)} cannot be read as a file`);
      throw error;
    }
  };
  let figures;
  try {
    const {reviewSet, reviewSetBytes} = await readReviewSet(runDirectory, options.run);
    const verdictBytes = await readRunFile(verdictsFile, `the run has no owner verdicts: ${verdictsFile}; run record first`);
    const verdicts = parseJsonObject(verdictBytes, 'owner-verdicts.json');
    const raw = {};
    for (const [name, path] of Object.entries(inputs)) raw[name] = await readFile(path);
    const json = name => parseJsonObject(raw[name], name);
    checkFreeze({reviewSet, reviewSetBytes, verdicts, raw, json, run: options.run, now: now()});

    const reviewed = reviewSet.cells.filter(isReviewed);
    const levels = new Map(verdicts.verdicts.map(entry => [entry.itemId, entry.level]));
    const joined = reviewed.map(cell => ({cell, owner: levels.get(itemId(reviewSet.seed, cell.id))}));
    figures = {
      schemaVersion: 1,
      run: options.run,
      seed: reviewSet.seed,
      sampleSize: reviewSet.sampleSize,
      frozenAt: reviewSet.frozenAt,
      freezeChecksum: sha256(reviewSetBytes),
      recordedAt: verdicts.recordedAt,
      ownerVerdictsChecksum: sha256(verdictBytes),
      figure1: {label: 'Grader against AI label, whole set (stored)', unit: 'output', source: 'labelGate in evaluation/results/codex-v3-3-reviewed.json', ...storedLabelGate(json('evaluation/results/codex-v3-3-reviewed.json'))},
      figure2: ownerFigure('Grader against owner', joined, graderDistance, 'the grader median'),
      figure3: ownerFigure('AI label against owner', joined, aiDistance, 'the AI range')
    };
  } catch (error) {
    if (error instanceof Refused) return refuse(`Score refused: ${error.message}`);
    throw error;
  }
  await writeJsonAtomic(figuresFile, figures);
  stdout.write(printFigures(figures));
  return 0;
}

async function main(args) {
  if (args[0] === 'freeze') return freeze(args.slice(1));
  if (args[0] === 'sheet') return sheet(args.slice(1));
  if (args[0] === 'record') return record(args.slice(1));
  if (args[0] === 'score') return score(args.slice(1));
  process.stderr.write(`${usage}\n`);
  return 1;
}

// Runs only when this file is the entry point, never when a test imports it.
const entryPoint = (() => { try { return realpathSync(process.argv[1]); } catch { return null; } })();
if (entryPoint === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
