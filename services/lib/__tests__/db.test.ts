const mockQuery = jest.fn();
const mockOn = jest.fn();
const mockEnd = jest.fn();

jest.mock('pg', () => ({
  Pool: jest.fn(() => ({
    on: mockOn,
    query: mockQuery,
    end: mockEnd,
  })),
}));

const { cleanupOldBlocks, findGaps, closePool } = require('../db');

describe('cleanupOldBlocks', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockQuery.mockResolvedValue({ rowCount: 3 });
  });

  afterAll(async () => {
    await closePool();
  });

  it('applies retention by chain time instead of ingestion time', async () => {
    await cleanupOldBlocks('7 days');

    expect(mockQuery).toHaveBeenCalledTimes(1);
    const [query] = mockQuery.mock.calls[0];
    expect(query).toContain('COALESCE(block_timestamp, created_at)');
    expect(query).toContain("INTERVAL '7 days'");
  });

  it('only searches for gaps inside the retained time window', async () => {
    mockQuery.mockResolvedValue({ rows: [] });

    await findGaps('7 days');

    expect(mockQuery).toHaveBeenCalledTimes(1);
    const [query] = mockQuery.mock.calls[0];
    expect(query).toContain('WHERE block_timestamp >= NOW()');
    expect(query).toContain("INTERVAL '7 days'");
  });
});

export {};
