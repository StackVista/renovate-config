const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const dist = process.argv[2] ?? path.dirname(fs.realpathSync(
  execFileSync('which', ['renovate-config-validator'], { encoding: 'utf8' }).trim(),
));
const load = file => require(path.join(dist, file));
const { getConfig } = load('config/defaults.js');
const { mergeChildConfig } = load('config/index.js');
const { resolveConfigPresets } = load('config/presets/index.js');
const { applyPackageRules } = load('util/package-rules/index.js');
const { branchifyUpgrades } = load('workers/repository/updates/branchify.js');
const { Vulnerabilities } = load('workers/repository/process/vulnerabilities.js');
const root = path.resolve(__dirname, '..');
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'renovate-node-'));
load('config/global.js').GlobalConfig.set({ platform: 'github', localDir: directory });
const read = name => JSON.parse(fs.readFileSync(path.join(root, `${name}.json`)));
const dep = (name, sourceUrl, datasource = 'npm') => ({
  depName: name, packageName: name, datasource, sourceUrl,
  versioning: load('modules/datasource/common.js').getDefaultVersioning(datasource),
  currentValue: '1.0.0', currentVersion: '1.0.0',
});
const update = type => ({
  updateType: type, newVersion: type === 'major' ? '2.0.0' : type === 'minor' ? '1.1.0' : '1.0.1',
  newValue: type === 'major' ? '2.0.0' : type === 'minor' ? '1.1.0' : '1.0.1',
  newMajor: type === 'major' ? 2 : 1, newMinor: type === 'minor' ? 1 : 0, newPatch: type === 'patch' ? 1 : 0,
});
const files = (deps, types = ['patch', 'minor', 'major']) => ({ npm: [{ packageFile: 'package.json', deps: deps.map(value => ({
  ...value, updates: types.map(update),
})) }] });

async function main() {
  const { config: recommended } = await resolveConfigPresets({ extends: ['config:recommended'] });
  // Consumers list the Node presets before the JVM ones, so java.json resets the monorepo groups node.json reapplies.
  async function compose(names) {
    let config = mergeChildConfig(getConfig(), recommended);
    for (const name of ['default', ...names]) {
      const preset = read(name);
      if (preset.extends) config = mergeChildConfig(config, (await resolveConfigPresets({ extends: preset.extends })).config);
      config = mergeChildConfig(config, { ...preset, extends: [] });
    }
    return mergeChildConfig(config, { semanticCommits: 'disabled', errors: [], warnings: [] });
  }
  const legacy = await compose(['node', 'java']);
  const config = await compose(['node', 'node-dashboard', 'node-automerge', 'java', 'java-dashboard', 'java-automerge']);

  const react = dep('react', 'https://github.com/facebook/react');
  const reactDom = dep('react-dom', 'https://github.com/facebook/react');
  const lodash = dep('lodash', 'https://github.com/lodash/lodash');
  const lodashDebounce = dep('lodash.debounce', 'https://github.com/lodash/lodash');
  const typesReact = dep('@types/react', 'https://github.com/DefinitelyTyped/DefinitelyTyped');
  const typesNode = dep('@types/node', 'https://github.com/DefinitelyTyped/DefinitelyTyped');
  const standalone = dep('left-pad', 'https://github.com/stevemao/left-pad');
  const { branches } = await branchifyUpgrades(config, files([react, reactDom, typesReact, typesNode, lodash, lodashDebounce, standalone]));
  assert.deepEqual(branches.map(branch => [branch.branchName, branch.upgrades.length]).sort(), [
    ['renovate/left-pad-1.0.x', 1], ['renovate/left-pad-1.x', 1], ['renovate/left-pad-2.x', 1],
    ['renovate/lodash-monorepo', 2], ['renovate/major-lodash-monorepo', 2], ['renovate/major-react-monorepo', 2],
    ['renovate/node-1.0.x', 1], ['renovate/node-1.x', 1], ['renovate/node-2.x', 1],
    ['renovate/patch-lodash-monorepo', 2], ['renovate/patch-react-monorepo', 2],
    ['renovate/react-1.0.x', 1], ['renovate/react-1.x', 1], ['renovate/react-2.x', 1], ['renovate/react-monorepo', 2],
  ]);
  for (const branch of branches) {
    assert.equal(branch.dependencyDashboardApproval, true, branch.branchName);
    assert.equal(branch.automerge, branch.updateType !== 'major', branch.branchName);
    assert.equal(branch.rebaseWhen, 'conflicted', branch.branchName);
    assert.equal(branch.minimumReleaseAge, '7 days', branch.branchName);
  }
  for (const [value, age] of [[dep('@stackstate/ui', 'https://github.com/example/ui'), '0 days'],
    [dep('vista', 'https://github.com/StackVista/vista'), '0 days'], [lodash, '7 days']]) {
    assert.equal((await applyPackageRules({ ...config, ...value, manager: 'npm', ...update('patch') })).minimumReleaseAge, age);
  }

  for (const type of ['patch', 'minor', 'major']) {
    const prior = await applyPackageRules({ ...legacy, ...lodash, manager: 'npm', ...update(type) });
    assert.equal(prior.automerge, false);
    assert.equal(prior.dependencyDashboardApproval, false);
  }
  const javaOnly = await compose(['java', 'java-dashboard', 'java-automerge']);
  const policy = ({ groupName, automerge, dependencyDashboardApproval, minimumReleaseAge, rebaseWhen }) =>
    ({ groupName, automerge, dependencyDashboardApproval, minimumReleaseAge, rebaseWhen });
  const others = [['maven', 'maven', 'com.fasterxml.jackson.core:jackson-databind', 'https://github.com/FasterXML/jackson-databind'],
    ['maven', 'maven', 'org.slf4j:slf4j-api', 'https://github.com/qos-ch/slf4j'], ['maven', 'maven', 'io.netty:netty-all', 'https://github.com/netty/netty'],
    ['dockerfile', 'docker', 'example', 'https://github.com/example/example'], ['github-actions', 'github-tags', 'actions/checkout', 'https://github.com/actions/checkout']];
  for (const [manager, datasource, name, sourceUrl] of others) {
    for (const type of ['patch', 'major']) {
      const value = { ...dep(name, sourceUrl, datasource), manager, ...update(type) };
      assert.deepEqual(policy(await applyPackageRules({ ...config, ...value })), policy(await applyPackageRules({ ...javaOnly, ...value })));
    }
  }

  const securityConfig = { ...config, packageRules: [...config.packageRules] };
  const securityFiles = files([react, reactDom, lodash], ['patch']);
  const fixes = { react: 'patch', lodash: 'patch' };
  await new Vulnerabilities({ getVulnerabilities: async (ecosystem, name) => fixes[name] ? [{
    id: `GHSA-${name}`, affected: [{ package: { ecosystem, name },
      ranges: [{ type: 'ECOSYSTEM', events: [{ introduced: '0' }, { fixed: update(fixes[name]).newVersion }] }] }],
  }] : [] }).appendVulnerabilityPackageRules(securityConfig, securityFiles);
  const security = await branchifyUpgrades(securityConfig, securityFiles);
  assert.deepEqual(security.branches.map(branch => [branch.branchName, branch.upgrades.length, branch.automerge,
    branch.dependencyDashboardApproval, branch.minimumReleaseAge ?? null]).sort(), [
    ['renovate/npm-lodash-vulnerability', 1, true, false, null],
    ['renovate/npm-react-vulnerability', 1, true, false, null],
    ['renovate/patch-react-monorepo', 1, true, true, '7 days'],
  ]);
  console.log('PASS: npm Renovate monorepo groups with other packages independent, JVM families unchanged with Node presets first, separate patch/minor/major branches, 7-day cool-down with StackVista exemptions, dashboard approval, patch/minor automerge with conflict-only rebases, unchanged opt-out and other managers, and security fixes without approval or cool-down');
}
main().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => fs.rmSync(directory, { recursive: true, force: true }));
