import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import CrudBuilder from '../src/CrudBuilder';
import {
  createMockContext,
  MockQueryBuilder,
  usersColumns,
  type MockContextResult,
} from './helpers';
import type { ColumnInfoMap, CrudBuilderOptionsType } from '../src/types';

// -- Defaults ----------------------------------------------

const TABLE = 'users';
const SCHEMA = 'public';

const defaultOptions: CrudBuilderOptionsType = {
  table: TABLE,
  schema: SCHEMA,
  hiddenFields: ['password'],
};

const defaultDbTables = { [`${SCHEMA}.${TABLE}`]: usersColumns };
const usersColumnsWithOptionalTypes: ColumnInfoMap = {
  ...usersColumns,
  availableAt: { data_type: 'timestamp', is_nullable: 'YES' },
  price: { data_type: 'numeric', is_nullable: 'YES' },
};

function buildContext(overrides: Parameters<typeof createMockContext>[0] = {}): MockContextResult {
  return createMockContext({
    dbTables: defaultDbTables,
    ...overrides,
  });
}

describe('Context bindings', () => {
  it('uses c.var.db when c.env.db is missing', async () => {
    const { c, db } = buildContext({
      queries: { _limit: ['10'] },
      queryResult: [{ id: 1, name: 'Alice' }],
      countResult: 1,
    });
    (c as unknown as { env: Record<string, unknown> }).env = {};

    const crud = new CrudBuilder(defaultOptions);
    await crud.get(c);

    expect(db.countBuilder.hasCalled('count')).toBe(true);
  });

  it('uses c.var.dbWrite when c.env.dbWrite is missing', async () => {
    const { c, dbWrite } = buildContext({
      body: { name: 'Alice' },
      writeResult: [{ id: 1, name: 'Alice' }],
    });
    (c as unknown as { env: Record<string, unknown> }).env = {};

    const crud = new CrudBuilder({ ...defaultOptions, dbTables: usersColumns });
    await crud.add(c);

    expect(dbWrite.queryBuilder.hasCalled('insert')).toBe(true);
  });
});

describe('Default WHERE filters', () => {
  const visibilityWhere = 'NOT "users"."isHidden" OR "users"."userId" = :currentUserId';

  function getNestedWhereRaw(db: MockContextResult['db']): unknown[] | undefined {
    const callback = db.queryBuilder.getCallArgs('andWhere')?.[0];
    expect(typeof callback).toBe('function');

    const nested = new MockQueryBuilder();
    (callback as (this: MockQueryBuilder) => void).call(nested);
    return nested.getCallArgs('whereRaw');
  }

  it('resolves defaultWhereRaw bindings from the authenticated user for lists', async () => {
    const context = buildContext({
      user: { userId: 42 },
      queries: { _limit: ['10'] },
    });
    const crud = new CrudBuilder({
      ...defaultOptions,
      defaultWhereRaw: visibilityWhere,
      defaultWhereRawBindings: {
        currentUserId: 'env.user.userId',
      },
    });

    await crud.get(context.c);

    expect(getNestedWhereRaw(context.db)).toEqual([
      visibilityWhere,
      { currentUserId: 42 },
    ]);
  });

  it('uses null for a missing context binding', async () => {
    const context = buildContext({
      queries: { _limit: ['10'] },
    });
    const crud = new CrudBuilder({
      ...defaultOptions,
      defaultWhereRaw: visibilityWhere,
      defaultWhereRawBindings: {
        currentUserId: 'env.user.userId',
      },
    });

    await crud.get(context.c);

    expect(getNestedWhereRaw(context.db)).toEqual([
      visibilityWhere,
      { currentUserId: null },
    ]);
  });

  it('keeps unbound defaultWhereRaw compatible', async () => {
    const context = buildContext({
      queries: { _limit: ['10'] },
    });
    const crud = new CrudBuilder({
      ...defaultOptions,
      defaultWhereRaw: '"users"."status" IS NOT NULL',
    });

    await crud.get(context.c);

    expect(getNestedWhereRaw(context.db)).toEqual([
      '"users"."status" IS NOT NULL',
    ]);
  });

  it('applies defaultWhere and bound defaultWhereRaw when reading by id', async () => {
    const context = buildContext({
      params: { id: '1' },
      user: { userId: 42 },
      queryResult: [{ id: 1, status: 'active', userId: 42 }],
    });
    const crud = new CrudBuilder({
      ...defaultOptions,
      defaultWhere: { status: 'active' },
      defaultWhereRaw: visibilityWhere,
      defaultWhereRawBindings: {
        currentUserId: 'env.user.userId',
      },
    });

    await crud.getById(context.c);

    const whereCalls = context.db.queryBuilder.getAllCalls('where');
    expect(whereCalls.some((call) =>
      call.args[0] === 'status' && call.args[1] === 'active',
    )).toBe(true);
    expect(getNestedWhereRaw(context.db)).toEqual([
      visibilityWhere,
      { currentUserId: 42 },
    ]);
  });
});

// -- 1. SQL Injection: _sort validation --------------------

describe('Security: _sort validation', () => {
  it('allows known column names', async () => {
    const { c, db } = buildContext({
      queries: { _sort: ['name'], _limit: ['10'] },
      queryResult: [{ id: 1, name: 'Alice' }],
      countResult: 1,
    });

    const crud = new CrudBuilder(defaultOptions);
    await crud.get(c);

    const orderCalls = db.queryBuilder.getAllCalls('orderBy');
    expect(orderCalls.length).toBe(1);
    expect(orderCalls[0].args[0]).toBe('name');
  });

  it('allows descending sort with -', async () => {
    const { c, db } = buildContext({
      queries: { _sort: ['-timeCreated'], _limit: ['10'] },
      queryResult: [],
      countResult: 0,
    });

    const crud = new CrudBuilder(defaultOptions);
    await crud.get(c);

    const orderCalls = db.queryBuilder.getAllCalls('orderBy');
    expect(orderCalls.length).toBe(1);
    expect(orderCalls[0].args[0]).toBe('timeCreated');
    expect(orderCalls[0].args[1]).toBe('desc');
  });

  it('allows random()', async () => {
    const { c, db } = buildContext({
      queries: { _sort: ['random()'], _limit: ['10'] },
      queryResult: [],
      countResult: 0,
    });

    const crud = new CrudBuilder(defaultOptions);
    await crud.get(c);

    const orderCalls = db.queryBuilder.getAllCalls('orderBy');
    expect(orderCalls.length).toBe(1);
  });

  it('silently ignores unknown sort fields', async () => {
    const { c, db } = buildContext({
      queries: {
        _sort: ['nonexistent_column'],
        _limit: ['10'],
      },
      queryResult: [],
      countResult: 0,
    });

    const crud = new CrudBuilder(defaultOptions);
    await crud.get(c);

    const orderCalls = db.queryBuilder.getAllCalls('orderBy');
    expect(orderCalls.length).toBe(0);
  });

  it('rejects SQL injection via _sort', async () => {
    const { c, db } = buildContext({
      queries: {
        _sort: ['name; DROP TABLE users--'],
        _limit: ['10'],
      },
      queryResult: [],
      countResult: 0,
    });

    const crud = new CrudBuilder(defaultOptions);
    await crud.get(c);

    const orderCalls = db.queryBuilder.getAllCalls('orderBy');
    expect(orderCalls.length).toBe(0);
  });

  it('filters mixed valid/invalid sort fields', async () => {
    const { c, db } = buildContext({
      queries: {
        _sort: ['-name,INJECTED,email'],
        _limit: ['10'],
      },
      queryResult: [],
      countResult: 0,
    });

    const crud = new CrudBuilder(defaultOptions);
    await crud.get(c);

    const orderCalls = db.queryBuilder.getAllCalls('orderBy');
    expect(orderCalls.length).toBe(3);
    expect(orderCalls[0].args[0]).toBe('name');
    expect(orderCalls[1].args[0]).toBe('email');
    expect(orderCalls[2].args[0]).toBe('id');
  });
});

// -- 2. Unfiltered WHERE keys ------------------------------

describe('Security: WHERE key validation', () => {
  it('allows known columns in query', async () => {
    const { c, db } = buildContext({
      queries: { status: ['active'], _limit: ['10'] },
      queryResult: [{ id: 1, status: 'active' }],
      countResult: 1,
    });

    const crud = new CrudBuilder(defaultOptions);
    await crud.get(c);

    expect(db.queryBuilder.hasCalled('where')).toBe(true);
  });

  it('silently ignores unknown columns', async () => {
    const { c, db } = buildContext({
      queries: { secret_column: ['hack'], _limit: ['10'] },
      queryResult: [],
      countResult: 0,
    });

    const crud = new CrudBuilder(defaultOptions);
    await crud.get(c);

    const whereCalls = db.queryBuilder.getAllCalls('where');
    // only `isDeleted=false` from checkDeleted, no `secret_column`
    const hasSecretCol = whereCalls.some((call) => {
      const arg = call.args[0];
      return typeof arg === 'string' && arg.includes('secret');
    });
    expect(hasSecretCol).toBe(false);
  });

  it('allows _from_ / _to_ for known columns', async () => {
    const { c, db } = buildContext({
      queries: { _from_age: ['18'], _to_age: ['65'], _limit: ['10'] },
      queryResult: [],
      countResult: 0,
    });

    const crud = new CrudBuilder(defaultOptions);
    await crud.get(c);

    const whereCalls = db.queryBuilder.getAllCalls('where');
    const ageFilters = whereCalls.filter((call) =>
      call.args[0] === 'age',
    );
    expect(ageFilters.length).toBe(2);
  });

  it('ignores _from_ / _to_ for unknown columns', async () => {
    const { c, db } = buildContext({
      queries: { _from_salary: ['100000'], _limit: ['10'] },
      queryResult: [],
      countResult: 0,
    });

    const crud = new CrudBuilder(defaultOptions);
    await crud.get(c);

    const whereCalls = db.queryBuilder.getAllCalls('where');
    const salaryFilters = whereCalls.filter((call) =>
      String(call.args[0]).includes('salary'),
    );
    expect(salaryFilters.length).toBe(0);
  });
});

// -- 3. Mass assignment in update --------------------------

describe('Security: mass assignment in update()', () => {
  it('filters unknown columns from update body', async () => {
    const { c, dbWrite } = buildContext({
      params: { id: '1' },
      body: {
        name: 'Updated',
        isAdmin: true,
        internalScore: 999,
      },
      queryResult: [{ id: 1, name: 'Updated' }],
      countResult: 1,
    });

    const crud = new CrudBuilder({ ...defaultOptions, dbTables: usersColumns });
    await crud.update(c);

    const updateCalls = dbWrite.queryBuilder.getAllCalls('update');
    expect(updateCalls.length).toBe(1);
    const data = updateCalls[0].args[0] as Record<string, unknown>;
    expect(data.name).toBe('Updated');
    expect(data).not.toHaveProperty('isAdmin');
    expect(data).not.toHaveProperty('internalScore');
  });

  it('removes readOnly fields from update body', async () => {
    const { c, dbWrite } = buildContext({
      params: { id: '1' },
      body: {
        name: 'Updated',
        id: 999,
        timeCreated: 'hacked',
      },
      queryResult: [{ id: 1, name: 'Updated' }],
      countResult: 1,
    });

    const crud = new CrudBuilder({ ...defaultOptions, dbTables: usersColumns });
    await crud.update(c);

    const updateCalls = dbWrite.queryBuilder.getAllCalls('update');
    const data = updateCalls[0].args[0] as Record<string, unknown>;
    expect(data).not.toHaveProperty('id');
    expect(data).not.toHaveProperty('timeCreated');
  });
});

// -- 4. URL params no longer merge into body ---------------

describe('Security: URL params not in body', () => {
  it('does not merge URL :id into insert data', async () => {
    const { c, dbWrite } = buildContext({
      params: { id: '999' },
      body: { name: 'New User', email: 'a@b.com' },
    });

    const crud = new CrudBuilder({ ...defaultOptions, dbTables: usersColumns });
    await crud.add(c);

    const insertCalls = dbWrite.queryBuilder.getAllCalls('insert');
    const data = insertCalls[0].args[0] as Record<string, unknown>;
    expect(data).not.toHaveProperty('id');
    expect(data.name).toBe('New User');
  });

  it('uses configured userIdFieldName when assigning owner on insert', async () => {
    const ownerColumns = {
      ...usersColumns,
      ownerId: { data_type: 'integer', is_nullable: 'NO' },
    };
    delete ownerColumns.userId;

    const { c, dbWrite } = buildContext({
      body: { name: 'Owned User', email: 'owned@example.com' },
      dbTables: { [`${SCHEMA}.${TABLE}`]: ownerColumns },
      user: { id: 42 },
    });

    const crud = new CrudBuilder({
      ...defaultOptions,
      dbTables: ownerColumns,
      userIdFieldName: 'ownerId',
    });
    await crud.add(c);

    const insertCalls = dbWrite.queryBuilder.getAllCalls('insert');
    const data = insertCalls[0].args[0] as Record<string, unknown>;

    expect(data.ownerId).toBe(42);
    expect(data).not.toHaveProperty('userId');
  });

  it('injects userId from token into insert data', async () => {
    const { c, dbWrite } = buildContext({
      body: { name: 'New User', email: 'a@b.com', userId: 999 },
      user: { userId: 7 },
    });

    const crud = new CrudBuilder({ ...defaultOptions, dbTables: usersColumns });
    await crud.add(c);

    const insertCalls = dbWrite.queryBuilder.getAllCalls('insert');
    const data = insertCalls[0].args[0] as Record<string, unknown>;

    expect(data.userId).toBe(7);
  });
});

// -- 5. Write input normalization --------------------------

describe('Write input normalization', () => {
  it('normalizes empty strings for nullable numeric and date fields on insert', async () => {
    const { c, dbWrite } = createMockContext({
      dbTables: { [`${SCHEMA}.${TABLE}`]: usersColumnsWithOptionalTypes },
      body: {
        name: 'New User',
        age: '',
        price: '',
        availableAt: '',
      },
    });

    const crud = new CrudBuilder(defaultOptions);
    await crud.add(c);

    const insertCalls = dbWrite.queryBuilder.getAllCalls('insert');
    const data = insertCalls[0].args[0] as Record<string, unknown>;
    expect(data.age).toBeNull();
    expect(data.price).toBeNull();
    expect(data.availableAt).toBeNull();
  });

  it('normalizes empty strings for nullable numeric and date fields on update', async () => {
    const { c, dbWrite } = createMockContext({
      dbTables: { [`${SCHEMA}.${TABLE}`]: usersColumnsWithOptionalTypes },
      params: { id: '1' },
      body: {
        age: '',
        price: '',
        availableAt: '',
      },
      queryResult: [{ id: 1, name: 'Updated' }],
      countResult: 1,
    });

    const crud = new CrudBuilder(defaultOptions);
    await crud.update(c);

    const updateCalls = dbWrite.queryBuilder.getAllCalls('update');
    const data = updateCalls[0].args[0] as Record<string, unknown>;
    expect(data.age).toBeNull();
    expect(data.price).toBeNull();
    expect(data.availableAt).toBeNull();
  });

  it('validates integer fields using table metadata from the request context', async () => {
    const { c } = buildContext({
      body: {
        name: 'New User',
        age: 'not-a-number',
      },
    });

    const crud = new CrudBuilder(defaultOptions);

    await expect(crud.add(c)).rejects.toThrow('INTEGER_REQUIRED');
  });
});

// -- 6. Cursor pagination with multi-sort ------------------

describe('Bug fix: cursor pagination with multi-sort', () => {
  it('accepts a legacy scalar cursor using the first sort field', async () => {
    const { c, db } = buildContext({
      queries: {
        _sort: ['-timeCreated,name'],
        _after: ['2024-01-15T12:00:00Z'],
        _limit: ['20'],
      },
      queryResult: [],
      countResult: 100,
    });

    const crud = new CrudBuilder(defaultOptions);
    await crud.get(c);

    const whereCalls = db.queryBuilder.getAllCalls('where');
    const cursorWhere = whereCalls.find((call) =>
      call.args[0] === 'timeCreated',
    );

    expect(cursorWhere).toBeDefined();
    expect(cursorWhere!.args[1]).toBe('<');
    expect(cursorWhere!.args[2]).toBe('2024-01-15T12:00:00Z');
  });

  it('creates a cursor from every sort value and adds a stable id tie breaker', async () => {
    const { c, db, getSet } = buildContext({
      queries: { _sort: ['-timeCreated,name'], _limit: ['1'] },
      queryResult: [{ id: 7, timeCreated: '2024-01-15T12:00:00Z', name: 'Alice' }],
      countResult: 2,
    });

    await new CrudBuilder(defaultOptions).get(c);

    const orderCalls = db.queryBuilder.getAllCalls('orderBy');
    expect(orderCalls.map((call) => call.args[0])).toEqual(['timeCreated', 'name', 'id']);
    const meta = getSet('meta') as { nextAfter: string };
    expect(JSON.parse(decodeURIComponent(meta.nextAfter))).toEqual([
      '2024-01-15T12:00:00Z', 'Alice', 7,
    ]);
  });

  it('filters later pages using all cursor values', async () => {
    const { c, db } = buildContext({
      queries: {
        _sort: ['-timeCreated,name'],
        _after: [JSON.stringify(['2024-01-15T12:00:00Z', 'Alice', 7])],
        _limit: ['1'],
      },
      queryResult: [],
      countResult: 2,
    });

    await new CrudBuilder(defaultOptions).get(c);
    const outer = db.queryBuilder.getCallArgs('andWhere')?.[0] as (this: MockQueryBuilder) => void;
    const cursor = new MockQueryBuilder();
    outer.call(cursor);
    expect(cursor.getAllCalls('orWhere').length).toBe(3);
  });
});

// -- 7. Array detection fix --------------------------------

describe('Bug fix: array detection in add()', () => {
  it('handles real array body correctly', async () => {
    const { c, dbWrite } = buildContext({
      body: [
        { name: 'Alice', email: 'a@b.com' },
        { name: 'Bob', email: 'b@b.com' },
      ],
    });

    const crud = new CrudBuilder({ ...defaultOptions, dbTables: usersColumns });
    await crud.add(c);

    const insertCalls = dbWrite.queryBuilder.getAllCalls('insert');
    const data = insertCalls[0].args[0] as unknown[];
    expect(Array.isArray(data)).toBe(true);
    expect(data.length).toBe(2);
  });

  it('does NOT treat numeric-keyed objects as arrays', async () => {
    const { c, dbWrite } = buildContext({
      body: { name: 'Single User', email: 'a@b.com' },
    });

    const crud = new CrudBuilder({ ...defaultOptions, dbTables: usersColumns });
    await crud.add(c);

    const insertCalls = dbWrite.queryBuilder.getAllCalls('insert');
    const data = insertCalls[0].args[0] as Record<string, unknown>;
    expect(Array.isArray(data)).toBe(false);
    expect(data.name).toBe('Single User');
  });
});

// -- 8. Negative page validation ---------------------------

describe('Bug fix: pagination validation', () => {
  it('clamps negative _page to 1', async () => {
    const { c, db } = buildContext({
      queries: { _page: ['-5'], _limit: ['10'] },
      queryResult: [],
      countResult: 100,
    });

    const crud = new CrudBuilder(defaultOptions);
    const { meta } = await crud.getRequestResult(c);

    expect(meta.page).toBe(1);
    const offsetCalls = db.queryBuilder.getAllCalls('offset');
    expect(offsetCalls.length).toBe(1);
    expect(Number(offsetCalls[0].args[0])).toBeGreaterThanOrEqual(0);
  });

  it('clamps _page=0 to 1', async () => {
    const { c } = buildContext({
      queries: { _page: ['0'], _limit: ['10'] },
      queryResult: [],
      countResult: 100,
    });

    const crud = new CrudBuilder(defaultOptions);
    const { meta } = await crud.getRequestResult(c);

    expect(meta.page).toBe(1);
  });

  it('clamps negative _skip to 0', async () => {
    const { c, db } = buildContext({
      queries: { _skip: ['-100'], _limit: ['10'] },
      queryResult: [],
      countResult: 100,
    });

    const crud = new CrudBuilder(defaultOptions);
    const { meta } = await crud.getRequestResult(c);

    expect(meta.skip).toBe(0);
  });

  it('pages never negative when skip > total', async () => {
    const { c } = buildContext({
      queries: { _skip: ['200'], _limit: ['10'] },
      queryResult: [],
      countResult: 50,
    });

    const crud = new CrudBuilder(defaultOptions);
    const { meta } = await crud.getRequestResult(c);

    expect(meta.pages).toBeGreaterThanOrEqual(1);
  });
});

// -- 9. Hidden fields --------------------------------------

describe('Hidden fields', () => {
  it('removes hidden fields from list results', async () => {
    const { c } = buildContext({
      queries: { _limit: ['10'] },
      queryResult: [
        { id: 1, name: 'Alice', password: 'secret123' },
        { id: 2, name: 'Bob', password: 'secret456' },
      ],
      countResult: 2,
    });

    const crud = new CrudBuilder({
      ...defaultOptions,
      hiddenFields: ['password'],
    });

    const { result } = await crud.getRequestResult(c);
    for (const row of result) {
      expect(row).not.toHaveProperty('password');
    }
  });

  it('shows owner-visible fields to owner', async () => {
    const mockRoles: any = {
      getPermissions: () => ({}),
      checkWildcardPermissions: ({ key }: { key: string }) =>
        key === 'users.view_email',
    };

    const { c } = buildContext({
      queries: { _limit: ['10'] },
      queryResult: [{ id: 1, name: 'Alice', email: 'a@b.com', userId: 42 }],
      countResult: 1,
      user: { userId: '42' },
      roles: mockRoles,
    });

    const crud = new CrudBuilder({
      ...defaultOptions,
      hiddenFields: ['email'],
      userIdFieldName: 'userId',
      permissions: {
        owner: ['users.view_email'],
        fields: {
          viewable: { 'users.view_email': ['email'] },
        },
      },
    });

    const { result } = await crud.getRequestResult(c);
    // owner with matching permission -> email visible
    expect(result[0]).toHaveProperty('email');
  });
});

describe('Visible fields', () => {
  it('keeps only configured fields in list results', async () => {
    const { c } = buildContext({
      queries: { _limit: ['10'] },
      queryResult: [
        { id: 1, name: 'Alice', email: 'a@b.com', password: 'secret' },
        { id: 2, name: 'Bob', email: 'b@b.com', password: 'secret' },
      ],
      countResult: 2,
    });

    const crud = new CrudBuilder({
      ...defaultOptions,
      fields: ['id', 'name'],
    });

    const { result } = await crud.getRequestResult(c);
    expect(result).toEqual([
      { id: 1, name: 'Alice' },
      { id: 2, name: 'Bob' },
    ]);
  });

  it('keeps only configured fields in item results', async () => {
    const { c, getSet } = buildContext({
      params: { id: '1' },
      queryResult: [{ id: 1, name: 'Alice', email: 'a@b.com' }],
    });

    const crud = new CrudBuilder({
      ...defaultOptions,
      fields: ['id', 'name'],
    });

    await crud.getById(c);
    expect(getSet('result')).toEqual({ id: 1, name: 'Alice' });
  });

  it('gives hiddenFields precedence over fields', async () => {
    const { c } = buildContext({
      queries: { _limit: ['10'] },
      queryResult: [{ id: 1, name: 'Alice', email: 'a@b.com' }],
      countResult: 1,
    });

    const crud = new CrudBuilder({
      ...defaultOptions,
      fields: ['id', 'name', 'email'],
      hiddenFields: ['email'],
    });

    const { result } = await crud.getRequestResult(c);
    expect(result).toEqual([{ id: 1, name: 'Alice' }]);
  });
});

// -- 10. Translations --------------------------------------

describe('Translations', () => {
  it('uses dict table for translated fields', async () => {
    const { c, db } = buildContext({
      queries: { _lang: ['de'], _limit: ['10'] },
      queryResult: [{ id: 1, name: 'Alice' }],
      countResult: 1,
    });

    const crud = new CrudBuilder({
      ...defaultOptions,
      translate: ['name'],
    });

    await crud.get(c);

    const columnArgs = db.queryBuilder.getCallArgs('column')?.[0] as string[];
    const translatedField = columnArgs.find((item) => item.includes('select text from dict'));
    const oldTableReference = ['from', ['lang', 's'].join('')].join(' ');
    expect(translatedField).toBeDefined();
    expect(translatedField).not.toContain(oldTableReference);
  });

  it('falls back to the original translated column even without a name column', async () => {
    const { c, db } = buildContext({ queries: { _lang: ['de'] } });
    await new CrudBuilder({ ...defaultOptions, translate: ['status'] }).get(c);
    const columns = db.queryBuilder.getCallArgs('column')?.[0] as string[];
    expect(columns.find(item => item.includes('select text from dict'))).toContain('limit 1), "users"."status"');
  });

  it('adds language filter for dict joins', async () => {
    const { c, db } = buildContext({
      queries: { _lang: ['de'], _limit: ['10'] },
      queryResult: [{ id: 1, name: 'Alice' }],
      countResult: 1,
    });

    const crud = new CrudBuilder({
      ...defaultOptions,
      join: [{
        table: 'dict',
        where: '"dict"."textKey" = "users"."status"',
        fields: ['text'],
      }],
    });

    await crud.get(c);

    const columnArgs = db.queryBuilder.getCallArgs('column')?.[0] as string[];
    const dictJoin = columnArgs.find((item) => item.includes('FROM "dict"'));
    expect(dictJoin).toContain("AND lang='de'");
  });
});

// -- 11. Soft delete ---------------------------------------

describe('Soft delete', () => {
  it('adds isDeleted=false when table has isDeleted column', async () => {
    const { c, db } = buildContext({
      queries: { _limit: ['10'] },
      queryResult: [],
      countResult: 0,
    });

    const crud = new CrudBuilder(defaultOptions);
    await crud.get(c);

    const whereCalls = db.queryBuilder.getAllCalls('where');
    const deletedFilter = whereCalls.find((call) => {
      const arg = call.args[0] as Record<string, unknown>;
      return typeof arg === 'object' && arg !== null && `${TABLE}.isDeleted` in arg;
    });
    expect(deletedFilter).toBeDefined();
  });

  it('skips isDeleted filter when includeDeleted=true', async () => {
    const { c, db } = buildContext({
      queries: { _limit: ['10'] },
      queryResult: [],
      countResult: 0,
    });

    const crud = new CrudBuilder({ ...defaultOptions, includeDeleted: true });
    await crud.get(c);

    const whereCalls = db.queryBuilder.getAllCalls('where');
    const deletedFilter = whereCalls.find((call) => {
      const arg = call.args[0] as Record<string, unknown>;
      return typeof arg === 'object' && arg !== null && `${TABLE}.isDeleted` in arg;
    });
    expect(deletedFilter).toBeUndefined();
  });
});

// -- 12. getQueryLimit with env vars -----------------------

describe('getQueryLimit (env vars)', () => {
  const origEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...origEnv };
  });

  it('returns undefined when unlimited is allowed and requested', async () => {
    process.env.CAN_GET_UNLIMITED = 'true';
    const { c } = buildContext({
      queries: { _unlimited: ['true'] },
      queryResult: [],
      countResult: 0,
    });

    const crud = new CrudBuilder(defaultOptions);
    const { meta } = await crud.getRequestResult(c);

    expect(meta.limit).toBe(0);
  });

  it('uses LIMIT_DEFAULT when no _limit in request', async () => {
    process.env.LIMIT_DEFAULT = '25';
    const { c, db } = buildContext({
      queries: {},
      queryResult: [],
      countResult: 0,
    });

    const crud = new CrudBuilder(defaultOptions);
    await crud.get(c);

    const limitCalls = db.queryBuilder.getAllCalls('limit');
    expect(limitCalls.length).toBe(1);
    expect(limitCalls[0].args[0]).toBe(25);
  });

  it('enforces a configured maximum for omitted and nonpositive limits', async () => {
    process.env.LIMIT_MAX = '50';
    delete process.env.LIMIT_DEFAULT;
    for (const value of [undefined, '0', '-1']) {
      const { c } = buildContext({ queries: value ? { _limit: [value] } : {} });
      const { meta } = await new CrudBuilder(defaultOptions).getRequestResult(c);
      expect(meta.limit).toBe(50);
    }
  });

  it('caps _limit to LIMIT_MAX', async () => {
    process.env.LIMIT_MAX = '50';
    const { c, db } = buildContext({
      queries: { _limit: ['1000'] },
      queryResult: [],
      countResult: 0,
    });

    const crud = new CrudBuilder(defaultOptions);
    await crud.get(c);

    const limitCalls = db.queryBuilder.getAllCalls('limit');
    expect(limitCalls[0].args[0]).toBe(50);
  });
});

// -- 13. Options methods -----------------------------------

describe('optionsGet()', () => {
  it('returns documented query parameters', () => {
    const crud = new CrudBuilder({
      ...defaultOptions,
      dbTables: usersColumns,
      searchFields: ['name'],
    });

    const opts = crud.optionsGet();
    expect(opts.queryParameters).toHaveProperty('_fields');
    expect(opts.queryParameters).toHaveProperty('_sort');
    expect(opts.queryParameters).toHaveProperty('_limit');
    expect(opts.queryParameters).toHaveProperty('_search');
    expect(opts.queryParameters).toHaveProperty('name');
  });
});

describe('Write visibility', () => {
  it('applies both response projections to the inserted row', async () => {
    const { c, getSet } = buildContext({
      body: { name: 'Alice' },
      writeResult: [{ id: 1, name: 'Alice', email: 'private', password: 'secret' }],
    });
    await new CrudBuilder({ ...defaultOptions, fields: ['id', 'name', 'password'] }).add(c);
    expect(getSet('result')).toEqual({ id: 1, name: 'Alice' });
  });

  for (const method of ['update', 'delete'] as const) {
    it(`applies both default filters on the writer for ${method}`, async () => {
      const ctx = buildContext({ params: { id: '1' }, user: { userId: 42 }, body: { name: 'Alice' } });
      await new CrudBuilder({
        ...defaultOptions,
        defaultWhere: { status: 'active' },
        defaultWhereRaw: '"userId" = :uid',
        defaultWhereRawBindings: { uid: 'env.user.userId' },
      })[method](ctx.c);
      const writer = ctx.dbWrite.queryBuilder;
      expect(writer.getAllCalls('where').some(({ args }) => args[0] === 'status' && args[1] === 'active')).toBe(true);
      const nested = new MockQueryBuilder();
      (writer.getCallArgs('andWhere')![0] as Function).call(nested);
      expect(nested.getCallArgs('whereRaw')).toEqual(['"userId" = :uid', { uid: 42 }]);
    });
  }
});

it('keeps a hidden column out of aliases and pagination metadata', async () => {
  const { c } = buildContext({
    queries: { _sort: ['password'], _limit: ['1'] },
    queryResult: [{ id: 1, password: 'secret', copy: 'secret' }],
  });
  const crud = new CrudBuilder({ ...defaultOptions, aliases: { password: 'copy' } });
  const { result, meta } = await crud.getRequestResult(c);
  expect(result).toEqual([{ id: 1 }]);
  expect(meta.nextAfter).toBeUndefined();
});

describe('Join permissions', () => {
  const detail = {
    table: 'notes',
    where: '"notes"."userId" = "users"."id"',
    permission: 'users.viewNotes',
  };

  it('omits a restricted default join without a roles service', async () => {
    const { c, db } = buildContext();
    await new CrudBuilder({ ...defaultOptions, join: [detail] }).get(c);
    expect(JSON.stringify(db.queryBuilder.getCallArgs('column'))).not.toContain('notes');
  });

  it('denies an explicit request for a restricted join', async () => {
    const { c } = buildContext({ queries: { _join: ['notes'], _fields: ['notes'] } });
    const crud = new CrudBuilder({ ...defaultOptions, joinOnDemand: [detail] });
    await expect(crud.get(c)).rejects.toThrow('ACCESS_DENIED');
  });

  it('includes the join with a matching permission', async () => {
    const { c, db } = buildContext({
      roles: {
        getPermissions: () => ({ 'users.viewNotes': true }),
        checkWildcardPermissions: ({ key, permissions }) => !!permissions[key],
      },
    });
    await new CrudBuilder({ ...defaultOptions, join: [detail] }).get(c);
    expect(JSON.stringify(db.queryBuilder.getCallArgs('column'))).toContain('notes');
  });
});
