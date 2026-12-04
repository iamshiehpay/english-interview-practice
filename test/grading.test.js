import {test} from 'node:test';
import assert from 'node:assert/strict';
import {median, spread, lowConfidence, quorum} from '../src/grading.js';

test('the median of three rating levels is the middle level, whatever the input order',()=>{
  assert.equal(median([1,2,3]),2);
  assert.equal(median([2,3,3]),3);
  assert.equal(median([1,2,4]),2);
  assert.equal(median([3,1,2]),2);
  assert.equal(median([4,4,1]),4);
});

test('one rating run is its own median with no spread',()=>{
  assert.equal(median([3]),3);
  assert.equal(spread([3]),0);
  assert.equal(lowConfidence([3]),false);
});

test('spread is the highest level minus the lowest',()=>{
  assert.equal(spread([1,2,3]),2);
  assert.equal(spread([2,2,2]),0);
  assert.equal(spread([4,1,2,3,4]),3);
});

test('a spread of two or more marks a rating low-confidence, and a spread of one does not',()=>{
  assert.equal(lowConfidence([1,2,3]),true);
  assert.equal(lowConfidence([1,1,3]),true);
  assert.equal(lowConfidence([1,4,4]),true);
  assert.equal(lowConfidence([2,3,3]),false);
  assert.equal(lowConfidence([2,2,2]),false);
});

test('with an even count of valid runs the median is the lower middle level',()=>{
  assert.equal(median([2,3]),2);
  assert.equal(median([3,2]),2);
  assert.equal(median([4,4]),4);
  assert.equal(median([1,2,3,4]),2);
  assert.equal(median([4,3,1,3]),3);
});

test('with an even count, two middle levels that differ mark the rating low-confidence',()=>{
  assert.equal(lowConfidence([2,3]),true);
  assert.equal(lowConfidence([3,2]),true);
  assert.equal(lowConfidence([2,2]),false);
  assert.equal(lowConfidence([2,2,3,3]),true);
  assert.equal(lowConfidence([1,3,3,4]),true,'equal middles, but a spread of three');
  assert.equal(lowConfidence([3,3,3,4]),false);
});

test('a quorum is a strict majority of the configured rating runs',()=>{
  assert.equal(quorum(1),1);
  assert.equal(quorum(3),2);
  assert.equal(quorum(5),3);
});
