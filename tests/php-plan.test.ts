import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { chmod, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyPlan, createPlan } from '../src/lib/php-plan';
import { applyPlanTool } from '../src/tools/apply-plan';
import { changeRoutePath } from '../src/tools/change-route-path';

const source = (name: string): string =>
  `<?php\nclass ${name}\n{\n    #[Route('/old')]\n    public function index() {}\n}\n`;

let dir: string;
const read = (name: string): Promise<string> => readFile(join(dir, name), 'utf-8');

const preview = () => changeRoutePath({ oldPath: '/old', newPath: '/new', preview: true }, dir);

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'php-plan-'));
  await writeFile(join(dir, 'A.php'), source('A'));
  await writeFile(join(dir, 'B.php'), source('B'));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

describe('plan and apply', () => {
  it('writes what was previewed, once', async () => {
    const { plan } = await preview();
    expect(await read('A.php')).toBe(source('A'));

    const raw = await applyPlanTool.execute({ plan: plan! }, { directory: dir } as never);

    expect(JSON.parse(raw as string).written).toEqual([join(dir, 'A.php'), join(dir, 'B.php')]);
    expect(await read('A.php')).toBe(source('A').replace('/old', '/new'));
    await expect(applyPlan(plan!, dir)).rejects.toThrow('unknown plan');
  });

  it('writes nothing when one file changed in the meantime', async () => {
    const { plan } = await preview();
    await writeFile(join(dir, 'B.php'), source('B') + '// edited\n');

    await expect(applyPlan(plan!, dir)).rejects.toThrow('B.php changed since the preview');
    expect(await read('A.php')).toBe(source('A'));
  });

  it('refuses a file that now leads out of the project', async () => {
    const { plan } = await preview();
    const outside = await mkdtemp(join(tmpdir(), 'php-outside-'));
    await writeFile(join(outside, 'B.php'), source('B'));
    await rm(join(dir, 'B.php'));
    await symlink(join(outside, 'B.php'), join(dir, 'B.php'));

    await expect(applyPlan(plan!, dir)).rejects.toThrow('nothing written');
    expect(await readFile(join(outside, 'B.php'), 'utf-8')).toBe(source('B'));
    await rm(outside, { recursive: true, force: true });
  });

  it('refuses output that does not parse', async () => {
    const path = join(dir, 'A.php');
    const plan = createPlan([{ path, before: source('A'), after: '<?php class {' }]);

    await expect(applyPlan(plan, dir)).rejects.toThrow('syntax error');
    expect(await read('A.php')).toBe(source('A'));
  });

  it('gives no plan without changes and drops the oldest of many', async () => {
    const none = await changeRoutePath({ oldPath: '/x', newPath: '/y', preview: true }, dir);
    expect(none.plan).toBeUndefined();

    const first = createPlan([]);
    for (let i = 0; i < 20; i++) createPlan([]);
    await expect(applyPlan(first, dir)).rejects.toThrow('unknown plan');
  });

  it('restores what it wrote when a later file cannot be written', async () => {
    const { plan } = await preview();
    await chmod(join(dir, 'B.php'), 0o444);

    await expect(applyPlan(plan!, dir)).rejects.toThrow('all files restored');
    expect(await read('A.php')).toBe(source('A'));
  });

  it('leaves a file that is not UTF-8 alone, with and without preview', async () => {
    const latin1 = Buffer.from(source('C') + '// \xfc\n', 'latin1');
    await writeFile(join(dir, 'C.php'), latin1);

    const previewed = await preview();
    expect(previewed.plan).toBeUndefined();
    expect(previewed.failedFiles?.[0]?.error).toBe('not UTF-8, left unchanged');

    await changeRoutePath({ oldPath: '/old', newPath: '/new' }, dir);
    expect(await readFile(join(dir, 'C.php'))).toEqual(latin1);
  });
});
