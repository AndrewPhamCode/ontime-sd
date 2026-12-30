import { describe, expect, it } from 'vitest';
import { formatCount, formatSignedMinutes } from './format';

describe('formatting', () => {
  it('keeps the sign, where direction is the point', () => {
    expect(formatSignedMinutes(-27)).toBe('-0.45');
    expect(formatSignedMinutes(27)).toBe('+0.45');
    expect(formatSignedMinutes(0)).toBe('0.00');
  });

  it('renders an em dash rather than NaN for missing values', () => {
    expect(formatSignedMinutes(Number.NaN)).toBe('—');
    expect(formatCount(null)).toBe('—');
  });

  it('groups counts', () => {
    expect(formatCount(50591)).toBe('50,591');
  });
});
