import { describe, expect, it } from 'vitest';
import { resolvePythonLocalConstantAliasAtPosition } from '../src/backend/pythonLocalConstantFlow';

describe('Python local constant alias flow', () => {
  it('preserves a unique alias assigned in both branches', () => {
    const source = 'def f(flag):\n    if flag:\n        message = ERROR_ID\n    else:\n        message = ERROR_ID\n    sendError(message)\n';
    expect(resolvePythonLocalConstantAliasAtPosition(source, 'message', source.indexOf('message)', 1)))
      .toEqual({ status: 'resolved', alias: 'ERROR_ID' });
  });

  it('rejects conflicting branch values, dynamic writes and unbound names', () => {
    const conflicting = 'def f(flag):\n    if flag:\n        message = FIRST_ID\n    else:\n        message = SECOND_ID\n    sendError(message)\n';
    expect(resolvePythonLocalConstantAliasAtPosition(conflicting, 'message', conflicting.lastIndexOf('message)')))
      .toEqual({ status: 'unknown', reason: 'branch-conflict' });
    const dynamic = 'def f():\n    message = load_id()\n    sendError(message)\n';
    expect(resolvePythonLocalConstantAliasAtPosition(dynamic, 'message', dynamic.lastIndexOf('message)')))
      .toEqual({ status: 'unknown', reason: 'dynamic' });
    expect(resolvePythonLocalConstantAliasAtPosition(dynamic, 'missing', dynamic.indexOf('sendError')))
      .toEqual({ status: 'unknown', reason: 'no-assignment' });
    const partial = 'def f(flag):\n    if flag:\n        message = ERROR_ID\n    sendError(message)\n';
    expect(resolvePythonLocalConstantAliasAtPosition(partial, 'message', partial.lastIndexOf('message)')))
      .toEqual({ status: 'unknown', reason: 'incomplete-branch' });
  });

  it('does not include writes from a nested function scope', () => {
    const source = 'def outer():\n    def inner():\n        message = OTHER_ID\n    message = ERROR_ID\n    sendError(message)\n';
    expect(resolvePythonLocalConstantAliasAtPosition(source, 'message', source.lastIndexOf('message)')))
      .toEqual({ status: 'resolved', alias: 'ERROR_ID' });
  });
});
