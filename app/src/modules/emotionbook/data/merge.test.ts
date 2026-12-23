import { describe, expect, it } from 'vitest';
import { decideRecord, decideTombstone } from './merge';

describe('merge decisions (WP-3)', () => {
  it('decideRecord follows newer-wins with ties keeping local', () => {
    expect(decideRecord(null, 0)).toBe('insert');
    expect(decideRecord(null, 1000)).toBe('insert');

    expect(decideRecord({ updatedAt: 1000, deletedAt: null }, 1001)).toBe('replace');
    expect(decideRecord({ updatedAt: 1000, deletedAt: null }, 1000)).toBe('keep');
    expect(decideRecord({ updatedAt: 1000, deletedAt: null }, 999)).toBe('keep');

    // Legacy record (updatedAt = 0) never overwrites an existing local row
    expect(decideRecord({ updatedAt: 0, deletedAt: null }, 0)).toBe('keep');
    expect(decideRecord({ updatedAt: 500, deletedAt: null }, 0)).toBe('keep');

    // Newer remote record resurrects an older tombstone
    expect(decideRecord({ updatedAt: 1000, deletedAt: 1000 }, 1500)).toBe('replace');
    expect(decideRecord({ updatedAt: 1000, deletedAt: 1000 }, 1000)).toBe('keep');
    expect(decideRecord({ updatedAt: 1000, deletedAt: 1000 }, 500)).toBe('keep');
  });

  it('decideTombstone follows newer-wins with ties keeping local', () => {
    expect(decideTombstone(null, 1000)).toBe('insert-stub');

    expect(decideTombstone({ updatedAt: 1000, deletedAt: null }, 1001)).toBe('apply');
    expect(decideTombstone({ updatedAt: 1000, deletedAt: null }, 1000)).toBe('keep');
    expect(decideTombstone({ updatedAt: 1000, deletedAt: null }, 999)).toBe('keep');

    // Newer tombstone replaces older tombstone timestamp
    expect(decideTombstone({ updatedAt: 1000, deletedAt: 1000 }, 2000)).toBe('apply');
    expect(decideTombstone({ updatedAt: 1000, deletedAt: 1000 }, 1000)).toBe('keep');
  });
});
