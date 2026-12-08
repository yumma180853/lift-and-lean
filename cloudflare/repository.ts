import type { D1Database } from '@cloudflare/workers-types';
import type { Repository, ListOptions, TableName, WriteMode, WriteRow } from '../api/_core/ports';
import { NotFoundError } from '../api/_core/errors';

const columns = new Map(Object.entries({
  $id: 'id', $createdAt: 'created_at', userId: 'owner', date: "json_extract(payload,'$.date')",
  workoutId: "json_extract(payload,'$.workoutId')", exerciseId: "json_extract(payload,'$.exerciseId')",
}));
function column(name: string) {
  const value = columns.get(name);
  if (!value) throw new Error('Unknown record column');
  return value;
}

export class PersonalRepository implements Repository {
  constructor(private db: D1Database) {}

  async putOwnedRows(table: TableName, owner: string, rows: WriteRow[], mode: WriteMode) {
    const conflict = mode === 'create' ? 'DO NOTHING' : 'DO UPDATE SET payload=json_patch(records.payload, excluded.payload)';
    const sql = 'INSERT INTO records(owner,collection,id,payload) VALUES(?,?,?,?) ON CONFLICT(owner,collection,id) ' + conflict;
    let created = 0;
    for (let i = 0; i < rows.length; i += 50) {
      const statements = rows.slice(i, i + 50).map(row => this.db.prepare(sql).bind(owner, table, row.rowId, JSON.stringify(row.data)));
      const results = await this.db.batch(statements);
      created += results.reduce((sum, row) => sum + row.meta.changes, 0);
    }
    return { created, existed: rows.length - created };
  }

  private async select(table: TableName, owner: string, options: ListOptions, all: boolean) {
    const where = ['owner=?', 'collection=?'];
    const bindings: (string | number)[] = [owner, table];
    for (const [name, value] of Object.entries(options.equals ?? {})) {
      where.push(column(name) + '=?');
      bindings.push(typeof value === 'boolean' ? Number(value) : value);
    }
    if (options.anyOf) {
      where.push(column(options.anyOf.column) + ' IN (SELECT value FROM json_each(?))');
      bindings.push(JSON.stringify(options.anyOf.values));
    }
    if (options.between) {
      where.push(column(options.between.column) + ' BETWEEN ? AND ?');
      bindings.push(options.between.from, options.between.to);
    }
    const order = options.orderDesc ? column(options.orderDesc) + ' DESC, id' : options.orderAsc ? column(options.orderAsc) + ', id' : 'id';
    let sql = 'SELECT id, payload, created_at FROM records WHERE ' + where.join(' AND ') + ' ORDER BY ' + order;
    if (!all) { sql += ' LIMIT ?'; bindings.push(options.limit ?? 100); }
    const { results } = await this.db.prepare(sql).bind(...bindings).all<{id:string; payload:string; created_at:string}>();
    return results.map(row => ({ ...JSON.parse(row.payload), $id: row.id, $createdAt: row.created_at }));
  }

  listRows(table: TableName, owner: string, options: ListOptions = {}) { return this.select(table, owner, options, false); }
  listAllRows(table: TableName, owner: string, options: ListOptions = {}) { return this.select(table, owner, options, true); }

  async patchOwnedRow(table: TableName, owner: string, id: string, data: Record<string, unknown>) {
    const result = await this.db.prepare('UPDATE records SET payload=json_patch(payload, ?) WHERE owner=? AND collection=? AND id=?')
      .bind(JSON.stringify(data), owner, table, id).run();
    if (!result.meta.changes) throw new NotFoundError();
  }

  async deleteOwnedRow(table: TableName, owner: string, id: string) {
    const result = await this.db.prepare('DELETE FROM records WHERE owner=? AND collection=? AND id=?').bind(owner, table, id).run();
    if (!result.meta.changes) throw new NotFoundError();
  }

  async appendServerRow(table: TableName, id: string, data: Record<string, unknown>) {
    await this.putOwnedRows(table, '@server', [{ rowId: id, data }], 'create');
  }

  async bumpServerCounter(table: TableName, id: string, field: string, seed: Record<string, unknown>) {
    if (field !== 'count') throw new Error('Unknown counter');
    const row = await this.db.prepare(`INSERT INTO records(owner,collection,id,payload) VALUES('@server',?,?,?)
      ON CONFLICT(owner,collection,id) DO UPDATE SET payload=json_set(records.payload,'$.count',json_extract(records.payload,'$.count')+1)
      RETURNING json_extract(payload,'$.count') AS count`).bind(table, id, JSON.stringify({...seed, count:1})).first<{count:number}>();
    if (!row) throw new Error('Counter unavailable');
    return row.count;
  }
}
