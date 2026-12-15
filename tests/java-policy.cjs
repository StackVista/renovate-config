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
const { mergeChildConfig, getManagerConfig } = load('config/index.js');
const { resolveConfigPresets } = load('config/presets/index.js');
const { applyPackageRules } = load('util/package-rules/index.js');
const { getDatasourceFor } = load('modules/datasource/common.js');
const { lookupUpdates } = load('workers/repository/process/lookup/index.js');
const { branchifyUpgrades } = load('workers/repository/updates/branchify.js');
const { flattenUpdates } = load('workers/repository/updates/flatten.js');
const { doAutoReplace } = load('workers/repository/update/branch/auto-replace.js');
const { detectVulnerabilityAlerts } = load('workers/repository/init/vulnerability.js');
const { Vulnerabilities } = load('workers/repository/process/vulnerabilities.js');
const { setPlatformApi } = load('modules/platform/index.js');
const platformApis = load('modules/platform/api.js').default;
const sbt = load('modules/manager/sbt/index.js');
const root = path.resolve(__dirname, '..');
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'renovate-java-'));
load('config/global.js').GlobalConfig.set({ platform: 'github', localDir: directory });
const read = name => JSON.parse(fs.readFileSync(path.join(root, `${name}.json`)));
const dep = (name, datasource = 'maven') => ({
  depName: name, packageName: name, datasource,
  versioning: load('modules/datasource/common.js').getDefaultVersioning(datasource),
  currentValue: '1.0.0', currentVersion: '1.0.0',
});
const update = type => ({
  updateType: type, newVersion: type === 'major' ? '2.0.0' : type === 'minor' ? '1.1.0' : '1.0.1',
  newValue: type === 'major' ? '2.0.0' : type === 'minor' ? '1.1.0' : '1.0.1',
  newMajor: type === 'major' ? 2 : 1,
  newMinor: type === 'minor' ? 1 : 0,
  newPatch: type === 'patch' ? 1 : 0,
});

async function main() {
  const { config: recommended } = await resolveConfigPresets({ extends: ['config:recommended'] });
  async function compose(names) {
    let config = mergeChildConfig(getConfig(), recommended);
    for (const name of ['default', 'java', ...names]) {
      config = mergeChildConfig(config, { ...read(name), extends: [] });
    }
    return mergeChildConfig(config, { semanticCommits: 'disabled', errors: [], warnings: [] });
  }
  const legacy = await compose([]);
  const config = await compose(['java-dashboard', 'java-automerge']);
  const patterns = getManagerConfig(config, 'sbt').managerFilePatterns;
  const matches = file => patterns.some(pattern => new RegExp(pattern.slice(1, -1)).test(file));
  for (const file of ['build.sbt', 'project/build.properties', 'project/Build.scala', 'project/src/main/scala/example/Dependencies.scala']) {
    assert(matches(file), `Missing file pattern for ${file}`);
  }
  assert(!matches('src/main/scala/example/App.scala'));

  const first = dep('com.fasterxml.jackson.core:jackson-core');
  const second = dep('com.fasterxml.jackson.core:jackson-databind');
  const unrelated = dep('commons-io:commons-io');
  getDatasourceFor('maven').getReleases = async () => ({
    releases: ['1.0.0', '1.0.1', '1.1.0', '2.0.0'].map(version => ({ version })),
  });
  getDatasourceFor('maven').postprocessRelease = async (_config, release) => release;
  const lookup = (await lookupUpdates(await applyPackageRules({ ...config, ...getManagerConfig(config, 'maven'), ...first, manager: 'maven' }))).unwrap();
  assert.equal(lookup.err, undefined);
  assert.deepEqual(lookup.val.updates.map(value => value.updateType).sort(), ['major', 'minor', 'patch']);
  const files = { maven: [{ packageFile: 'pom.xml', deps: [first, second, unrelated].map(value => ({
    ...value, updates: ['patch', 'minor', 'major'].map(update),
  })) }] };
  const { branches } = await branchifyUpgrades(config, files);
  assert.deepEqual(branches.map(branch => [branch.updateType, branch.upgrades.length]).sort(),
    [['major', 1], ['major', 2], ['minor', 1], ['minor', 2], ['patch', 1], ['patch', 2]]);
  assert.equal(branches.find(branch => branch.upgrades.length === 2 && branch.updateType === 'major').branchName, 'renovate/major-jackson');
  for (const branch of branches) {
    assert.equal(branch.dependencyDashboardApproval, true);
    assert.equal(branch.automerge, branch.updateType !== 'major');
    assert.equal(branch.rebaseWhen, 'conflicted');
  }
  for (const type of ['patch', 'minor', 'major']) {
    const prior = await applyPackageRules({ ...legacy, ...first, manager: 'maven', ...update(type) });
    assert.equal(prior.automerge, false);
    assert.equal(prior.dependencyDashboardApproval, false);
  }
  for (const manager of ['npm', 'dockerfile', 'github-actions']) {
    const result = await applyPackageRules({ ...config, ...dep('example', 'npm'), manager, ...update('patch') });
    assert.equal(result.dependencyDashboardApproval, false);
    assert.equal(result.automerge, false);
  }
  const mixed = await branchifyUpgrades(config, {
    scalafmt: [{ packageFile: '.scalafmt.conf', deps: [{ ...dep('scalameta/scalafmt', 'github-releases'), updates: [update('patch')] }] }],
    npm: [{ packageFile: 'package.json', deps: [{ ...dep('example', 'npm'), updates: [update('patch')] }] }],
  });
  assert.deepEqual(mixed.branches.map(branch => [branch.manager, branch.upgrades.length, branch.automerge]).sort(),
    [['npm', 1, false], ['scalafmt', 1, true]]);

  for (const type of ['patch', 'minor', 'major']) {
    platformApis.set('github', { ...platformApis.get('github'), getVulnerabilityAlerts: async () => [{ security_vulnerability: {
      package: { ecosystem: 'maven', name: first.packageName },
      first_patched_version: { identifier: update(type).newVersion }, severity: 'high',
    }, security_advisory: { ghsa_id: 'GHSA-fixture', identifiers: [], severity: 'high', summary: 'fixture', description: '', references: [] } }] });
    setPlatformApi('github');
    const github = await detectVulnerabilityAlerts(config);
    const packages = { maven: [{ packageFile: 'pom.xml', deps: [{ ...first, updates: [update(type)] }] }] };
    const [alert] = await flattenUpdates(github, packages);
    assert.equal(alert.isVulnerabilityAlert, true);
    assert.equal(alert.dependencyDashboardApproval, false);
    assert.equal(alert.automerge, type !== 'major');
    assert.equal(alert.minimumReleaseAge, null);
    assert.equal(alert.prCreation, 'immediate');
    const [githubBranch] = (await branchifyUpgrades(github, packages)).branches;
    assert.equal(githubBranch.branchName, `renovate/${{ patch: 'patch-', minor: '', major: 'major-' }[type]}jackson-vulnerability`);

    const osvConfig = { ...config, packageRules: [...config.packageRules] };
    const osv = new Vulnerabilities({ getVulnerabilities: async (ecosystem, name) => [{
      id: 'GHSA-fixture', affected: [{ package: { ecosystem, name },
        ranges: [{ type: 'ECOSYSTEM', events: [{ introduced: '0' }, { fixed: update(type).newVersion }] }] }],
    }] });
    await osv.appendVulnerabilityPackageRules(osvConfig, packages);
    const [osvAlert] = await flattenUpdates(osvConfig, packages);
    assert.equal(osvAlert.isVulnerabilityAlert, true);
    assert.equal(osvAlert.dependencyDashboardApproval, false);
    assert.equal(osvAlert.automerge, type !== 'major');
  }

  const logging = ['org.slf4j:slf4j-api', 'ch.qos.logback:logback-classic', 'org.apache.logging.log4j:log4j-core'].map(name => dep(name));
  for (const value of logging) {
    assert.equal((await applyPackageRules({ ...config, ...value, manager: 'maven', ...update('minor') })).separateMajorMinor, false);
  }
  for (const [types, automerge] of [[['major', 'minor', 'patch'], false], [['patch', 'minor', 'patch'], true]]) {
    const grouped = await branchifyUpgrades(config, { maven: [{ packageFile: 'pom.xml', deps: logging.map((value, index) => ({
      ...value, updates: [update(types[index])],
    })) }] });
    assert.deepEqual(grouped.branches.map(branch => [branch.branchName, branch.upgrades.length, branch.automerge]), [['renovate/logging', 3, automerge]]);
  }

  const annotations = dep('com.fasterxml.jackson.core:jackson-annotations');
  const routine = dep('com.fasterxml.jackson.module:jackson-module-scala');
  const fixes = { [first.packageName]: 'patch', [second.packageName]: 'patch', [annotations.packageName]: 'major', [unrelated.packageName]: 'minor', example: 'patch' };
  const securityConfig = { ...config, packageRules: [...config.packageRules] };
  const securityFiles = {
    maven: [{ packageFile: 'pom.xml', deps: [first, second, annotations, unrelated, routine].map(value => ({
      ...value, updates: [update(fixes[value.packageName] ?? 'patch')],
    })) }],
    npm: [{ packageFile: 'package.json', deps: [{ ...dep('example', 'npm'), updates: [update('patch')] }] }],
  };
  await new Vulnerabilities({ getVulnerabilities: async (ecosystem, name) => fixes[name] ? [{
    id: `GHSA-${name}`, affected: [{ package: { ecosystem, name },
      ranges: [{ type: 'ECOSYSTEM', events: [{ introduced: '0' }, { fixed: update(fixes[name]).newVersion }] }] }],
  }] : [] }).appendVulnerabilityPackageRules(securityConfig, securityFiles);
  const security = await branchifyUpgrades(securityConfig, securityFiles);
  assert.deepEqual(security.branches.map(branch => [branch.branchName, branch.prTitle, branch.upgrades.length, branch.automerge, branch.dependencyDashboardApproval]).sort(), [
    ['renovate/major-jackson-vulnerability', 'Update dependency com.fasterxml.jackson.core:jackson-annotations to v2 [SECURITY]', 1, false, false],
    ['renovate/maven-commons-io-commons-io-vulnerability', 'Update dependency commons-io:commons-io to 1.1.0 [SECURITY]', 1, true, false],
    ['renovate/npm-example-vulnerability', 'Update dependency example to 1.0.1 [SECURITY]', 1, false, false],
    ['renovate/patch-jackson', 'Update dependency com.fasterxml.jackson.module:jackson-module-scala to 1.0.1', 1, true, true],
    ['renovate/patch-jackson-vulnerability', 'Update Jackson to 1.0.1 [SECURITY]', 2, true, false],
  ]);

  const java = read('java');
  const families = java.packageRules.filter(rule => rule.groupName);
  assert(families.length > 0);
  for (const rule of families) assert.equal(rule.groupSlug, rule.groupName, `${rule.groupName} needs a groupSlug equal to its groupName`);
  const sample = pattern => pattern.startsWith('/')
    ? pattern.slice(1, -1).replace(/^\^/, '').replace(/\((\w+)(\|[^)]*)?\)/g, '$1').replace(/\[\.:\]/g, '.').replace(/\\\./g, '.') + 'example'
    : pattern;
  const familyDeps = families.flatMap(rule => rule.matchPackageNames.map(pattern => {
    const name = sample(pattern);
    if (pattern.startsWith('/')) assert(new RegExp(pattern.slice(1, -1)).test(name), `${name} must match ${pattern}`);
    return { family: rule.groupName, ...dep(name) };
  }));
  const familyFixes = Object.fromEntries(familyDeps.map(value => [value.packageName, 'minor']));
  const familyConfig = { ...config, packageRules: [...config.packageRules] };
  const familyFiles = { gradle: [{ packageFile: 'build.gradle', deps: familyDeps.map(value => ({ ...value, updates: [update('minor')] })) }] };
  await new Vulnerabilities({ getVulnerabilities: async (ecosystem, name) => familyFixes[name] ? [{
    id: `GHSA-${name}`, affected: [{ package: { ecosystem, name },
      ranges: [{ type: 'ECOSYSTEM', events: [{ introduced: '0' }, { fixed: update('minor').newVersion }] }] }],
  }] : [] }).appendVulnerabilityPackageRules(familyConfig, familyFiles);
  const expectedFamilies = {};
  for (const value of familyDeps) {
    const branch = `renovate/${value.family.toLowerCase().replace(/ /g, '-')}-vulnerability`;
    expectedFamilies[branch] = (expectedFamilies[branch] ?? 0) + 1;
  }
  const familyBranches = (await branchifyUpgrades(familyConfig, familyFiles)).branches;
  assert.deepEqual(Object.fromEntries(familyBranches.map(branch => [branch.branchName, branch.upgrades.length])), expectedFamilies);

  const goDeps = [['go.mod', 'v1.0.0', 'v1.2.0'], ['tools/go.mod', 'v1.1.0', 'v1.3.0']].map(([packageFile, version, fix]) => ({
    packageFile, deps: [{ ...dep('github.com/example/lib', 'go'), currentValue: version, currentVersion: version,
      updates: [{ ...update('minor'), newValue: fix, newVersion: fix }] }],
  }));
  const goConfig = { ...config, packageRules: [...config.packageRules] };
  await new Vulnerabilities({ getVulnerabilities: async (ecosystem, name) => [{
    id: 'GHSA-go', affected: [{ package: { ecosystem, name },
      ranges: [{ type: 'ECOSYSTEM', events: [{ introduced: '0' }, { fixed: '1.2.0' }] }] }],
  }] }).appendVulnerabilityPackageRules(goConfig, { gomod: goDeps });
  const goBranches = (await branchifyUpgrades(goConfig, { gomod: goDeps })).branches;
  assert.deepEqual(goBranches.map(branch => [branch.branchName, branch.prTitle, branch.upgrades.length]),
    [['renovate/go-github.com-example-lib-vulnerability', 'Update dependency github.com/example/lib [SECURITY]', 2]]);

  const day = 24 * 60 * 60 * 1000;
  const released = (version, days) => ({ version, releaseTimestamp: new Date(Date.now() - days * day).toISOString() });
  getDatasourceFor('maven').getReleases = async () => ({
    releases: [released('1.0.0', 60), released('1.0.1', 30), released('1.0.2', 1), released('1.0.0.sts1', 60), released('1.0.1.sts1', 1)],
  });
  const newest = async (rules, value) => (await lookupUpdates(await applyPackageRules({
    ...rules, ...getManagerConfig(rules, 'maven'), ...value, manager: 'maven',
  }))).unwrap().val.updates.map(result => [result.newValue, result.pendingChecks ?? false]);
  const thirdParty = { ...unrelated, packageName: 'org.example:lib', depName: 'org.example:lib' };
  assert.deepEqual(await newest(mergeChildConfig(config, { packageRules: [{ allowedVersions: '!/sts/' }] }), thirdParty), [['1.0.1', false]]);
  assert.deepEqual(await newest(mergeChildConfig(config, { packageRules: [{ allowedVersions: '!/sts/' }] }),
    { ...thirdParty, packageName: 'com.stackstate:lib', depName: 'com.stackstate:lib' }), [['1.0.2', false]]);
  assert.deepEqual(await newest(mergeChildConfig(config, { packageRules: [{ allowedVersions: '!/sts/' }] }),
    { ...thirdParty, packageName: 'com.stackvista:lib', depName: 'com.stackvista:lib' }), [['1.0.2', false]]);
  assert.deepEqual(await newest(mergeChildConfig(config, { packageRules: [{ allowedVersions: '/sts/' }] }),
    { ...thirdParty, currentValue: '1.0.0.sts1', currentVersion: '1.0.0.sts1' }), [['1.0.1.sts1', false]]);
  getDatasourceFor('maven').getReleases = async () => ({
    sourceUrl: 'https://github.com/StackVista/example',
    releases: [released('1.0.0', 60), released('1.0.1', 30), released('1.0.2', 1)],
  });
  assert.deepEqual(await newest(config, { ...thirdParty, packageName: 'org.example:vista-lib', depName: 'org.example:vista-lib' }), [['1.0.2', false]]);
  getDatasourceFor('maven').getReleases = async () => ({
    releases: [released('1.0.0', 60), released('1.0.1', 30), released('1.0.2', 1), released('1.0.0.sts1', 60), released('1.0.1.sts1', 1)],
  });
  const cooldownAlert = mergeChildConfig(config, { packageRules: [{ allowedVersions: '!/sts/' }] });
  await new Vulnerabilities({ getVulnerabilities: async (ecosystem, name) => [{
    id: 'GHSA-cooldown', affected: [{ package: { ecosystem, name },
      ranges: [{ type: 'ECOSYSTEM', events: [{ introduced: '0' }, { fixed: '1.0.2' }] }] }],
  }] }).appendVulnerabilityPackageRules(cooldownAlert, { maven: [{ packageFile: 'pom.xml', deps: [thirdParty] }] });
  assert.deepEqual(await newest(cooldownAlert, thirdParty), [['1.0.2', false]]);
  getDatasourceFor('sbt-plugin').getReleases = async () => ({ releases: ['1.0.0', '1.0.1'].map(version => ({ version })) });
  const plugin = { ...dep('com.github.sbt:sbt-native-packager', 'sbt-plugin'), manager: 'sbt' };
  assert.deepEqual((await lookupUpdates(await applyPackageRules({ ...config, ...getManagerConfig(config, 'sbt'), ...plugin })))
    .unwrap().val.updates.map(result => [result.newValue, result.pendingChecks ?? false]), [['1.0.1', false]]);
  const npmAge = await applyPackageRules({ ...config, ...dep('example', 'npm'), manager: 'npm', ...update('patch') });
  assert.equal(npmAge.minimumReleaseAge, '0 days');

  const fork = { ...dep('org.example:fork'), currentValue: '1.0.0.sts1', currentVersion: '1.0.0.sts1' };
  getDatasourceFor('maven').getReleases = async () => ({
    releases: ['1.0.0.sts1', '1.0.1', '1.0.1.sts1'].map(version => ({ version })),
  });
  const consumer = mergeChildConfig(config, { packageRules: [{ matchPackageNames: [fork.packageName], allowedVersions: '/sts/' }] });
  const forkUpdates = async rules => (await lookupUpdates(await applyPackageRules({
    ...rules, ...getManagerConfig(rules, 'maven'), ...fork, manager: 'maven',
  }))).unwrap().val.updates;
  assert.deepEqual((await forkUpdates(consumer)).map(value => value.newValue), ['1.0.1.sts1']);
  const forkAlert = { ...consumer, packageRules: [...consumer.packageRules] };
  await new Vulnerabilities({ getVulnerabilities: async (ecosystem, name) => [{
    id: 'GHSA-fork', affected: [{ package: { ecosystem, name },
      ranges: [{ type: 'ECOSYSTEM', events: [{ introduced: '0' }, { fixed: '1.0.1' }] }] }],
  }] }).appendVulnerabilityPackageRules(forkAlert, { maven: [{ packageFile: 'pom.xml', deps: [fork] }] });
  const alertUpdates = await forkUpdates(forkAlert);
  assert.deepEqual(alertUpdates.map(value => value.newValue), ['1.0.1']);
  const forkFiles = { maven: [{ packageFile: 'pom.xml', deps: [{ ...fork, updates: alertUpdates }] }] };
  assert.deepEqual(await flattenUpdates(forkAlert, forkFiles), []);
  const unguarded = { ...forkAlert, packageRules: forkAlert.packageRules.filter(rule => rule.matchNewValue !== '!/sts/') };
  const [replacement] = await flattenUpdates(unguarded, forkFiles);
  assert.equal(replacement.newValue, '1.0.1');
  assert.equal(replacement.automerge, true);

  const file = 'project/src/main/scala/example/Dependencies.scala';
  const source = 'val jacksonVersion = "1.0.0"\nval core = "com.fasterxml.jackson.core" % "jackson-core" % jacksonVersion\nval bind = "com.fasterxml.jackson.core" % "jackson-databind" % jacksonVersion\n';
  fs.mkdirSync(path.dirname(path.join(directory, file)), { recursive: true });
  fs.writeFileSync(path.join(directory, file), source);
  const extracted = await sbt.extractAllPackageFiles({}, [file]);
  assert.equal(extracted[0].deps.length, 2);
  extracted[0].deps.forEach(value => { value.updates = [update('patch')]; });
  const coupled = await branchifyUpgrades(config, { sbt: extracted });
  assert.equal(coupled.branches.length, 1);
  assert.equal(coupled.branches[0].upgrades.length, 2);
  let rewritten = source;
  for (const value of coupled.branches[0].upgrades) rewritten = await doAutoReplace(value, rewritten, false);
  assert.equal(rewritten, source.replace('"1.0.0"', '"1.0.1"'));
  console.log('PASS: JVM extraction/rewrites, independent families, logging lockstep including majors, conflict-only rebases, family-grouped majors and security fixes (rule slugs, every family on Gradle), 7-day cool-down with security/StackVista/StackVista-source/sbt-plugin exemptions, sts fork security guard, ordinary dashboard/automerge, multi-version security titles and generated GitHub/OSV security patch/minor/major policy');
}
main().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => fs.rmSync(directory, { recursive: true, force: true }));
