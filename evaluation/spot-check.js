// Sampled calibration: the owner's blind spot-check of the grader's ratings on the saved
// 3.3 suite run. `freeze` fixes the review set from the saved files before the owner sees
// any grader value. It reads its inputs only, makes no model call and writes no ledger.
import {createHash} from 'node:crypto';
import {realpathSync} from 'node:fs';
import {mkdir, readFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {dimensions} from '../src/domain.js';
import {median} from '../src/grading.js';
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

const usage = 'Usage: node evaluation/spot-check.js freeze --run <id> [--sample-size K] [--seed S] [--output-root DIR]';
const sha256 = data => createHash('sha256').update(data).digest('hex');

function freezeOptions(args) {
  const options = {run: null, sampleSize: DEFAULT_SAMPLE_SIZE, seed: DEFAULT_SEED, outputRoot: join(project, '.workspace', 'spot-check')};
  for (let index = 0; index < args.length; index++) {
    const name = args[index];
    if (!['--run', '--sample-size', '--seed', '--output-root'].includes(name)) throw Error(`Unknown option ${name}. ${usage}`);
    const value = args[++index];
    if (!value || value.startsWith('--')) throw Error(`${name} requires a value`);
    if (name === '--run') options.run = value;
    else if (name === '--seed') options.seed = value;
    else if (name === '--output-root') options.outputRoot = resolve(value);
    else options.sampleSize = Number(value);
  }
  if (!options.run) throw Error(`--run is required. ${usage}`);
  // A run id names one directory directly under the output root.
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(options.run)) throw Error('--run requires letters, digits, dots, underscores or hyphens, starting with a letter or digit');
  if (!Number.isInteger(options.sampleSize) || options.sampleSize < 1 || options.sampleSize > MAX_SAMPLE_SIZE) throw Error(`--sample-size requires an integer from 1 to ${MAX_SAMPLE_SIZE}`);
  return options;
}

// One cell per case and dimension, in manifest case order. A cell disagrees when any of
// its three repeat levels falls outside the approved AI range (containment, as in the
// label gate); its grader value is the median of the three repeats.
// Refuses, naming the case and the check but never any content, unless each case has
// exactly repeats 1, 2 and 3, every level is an integer from 1 to 4, and the case has one
// approved label whose range per dimension is two integers from 1 to 4, minimum first.
class InvalidInput extends Error {}
const isLevel = value => Number.isInteger(value) && value >= 1 && value <= 4;
function buildCells({manifest, results, labels}) {
  const cells = [];
  for (const {id: caseId} of manifest.cases) {
    const invalid = check => { throw new InvalidInput(`Case ${caseId}: ${check}`); };
    const repeats = results.results.filter(result => result.caseId === caseId).sort((a, b) => a.repeat - b.repeat);
    if (JSON.stringify(repeats.map(result => result.repeat)) !== '[1,2,3]') invalid('results must hold exactly repeats 1, 2 and 3');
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
  return cells;
}

// Every disagreeing cell, plus the first K agreeing cells after sorting their IDs by the
// SHA-256 of `<seed>:<cellId>`.
function selectReviewSet(cells, {seed, sampleSize}) {
  const sample = new Set(cells.filter(cell => !cell.disagreement)
    .map(cell => ({id: cell.id, key: sha256(`${seed}:${cell.id}`)}))
    .sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
    .slice(0, sampleSize).map(item => item.id));
  return cells.map(cell => ({...cell, group: cell.disagreement ? 'disagreement' : sample.has(cell.id) ? 'sample' : null}));
}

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
  const json = name => JSON.parse(raw[name].toString('utf8'));
  let built;
  try {
    built = buildCells({
      manifest: json('evaluation/v1/manifest.json'),
      results: json('evaluation/results/codex-v3-3.json'),
      labels: json('evaluation/v3-3/human-labels.json')
    });
  } catch (error) {
    if (error instanceof InvalidInput) return refuse(`Spot-check inputs refused: ${error.message}`);
    throw error;
  }
  const cells = selectReviewSet(built, options);
  const counts = {
    cells: cells.length,
    disagreeing: cells.filter(cell => cell.disagreement).length,
    agreeing: cells.filter(cell => !cell.disagreement).length,
    reviewed: cells.filter(cell => cell.group).length
  };

  const runDirectory = join(options.outputRoot, options.run), reviewSetFile = join(runDirectory, 'review-set.json');
  // A frozen review set is never overwritten: creating the run directory fails if it exists.
  await mkdir(options.outputRoot, {recursive: true});
  try { await mkdir(runDirectory); } catch (error) {
    if (error.code === 'EEXIST') return refuse(`Spot-check run already exists: ${runDirectory}; choose a new --run id`);
    throw error;
  }
  await writeJsonAtomic(reviewSetFile, {schemaVersion: 1, run: options.run, seed: options.seed, sampleSize: options.sampleSize, inputChecksums: checksums, counts, cells, frozenAt: now().toISOString()});
  stdout.write(`${JSON.stringify({run: options.run, seed: options.seed, sampleSize: options.sampleSize, counts, reviewSet: reviewSetFile}, null, 2)}\n`);
  return 0;
}

async function main(args) {
  if (args[0] !== 'freeze') { process.stderr.write(`${usage}\n`); return 1; }
  return freeze(args.slice(1));
}

// Runs only when this file is the entry point, never when a test imports it.
const entryPoint = (() => { try { return realpathSync(process.argv[1]); } catch { return null; } })();
if (entryPoint === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
