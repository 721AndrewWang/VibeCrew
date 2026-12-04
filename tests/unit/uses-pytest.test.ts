import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { usesPytest } from '../../server/testRunner';

// Whether a project tests with pytest (server/testRunner usesPytest): from its configuration or its
// dependencies, not from a mention of pytest in a comment or another tool's settings.

const project = (files: Record<string, string>) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-pytest-'));
  for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), text);
  return dir;
};

describe('a project that tests with pytest', () => {
  it('is found from its configuration or its dependencies', () => {
    expect(usesPytest(project({ 'pyproject.toml': '[tool.pytest.ini_options]\ntestpaths = ["tests"]\n' }))).toBe(true);
    expect(usesPytest(project({ 'pyproject.toml': '[dependency-groups]\ndev = ["pytest>=8", "ruff"]\n' }))).toBe(true);
    expect(usesPytest(project({ 'pyproject.toml': '[tool.poetry.group.dev.dependencies]\npytest = "^8.0"\n' }))).toBe(true);
    expect(usesPytest(project({ 'requirements-dev.txt': 'pytest==8.3\n' }))).toBe(true);
    expect(usesPytest(project({ 'conftest.py': '' }))).toBe(true);
    expect(usesPytest(project({ 'pyproject.toml': '[project]\ndependencies = ["foo @ git+https://x#egg=foo", "pytest"]\n' }))).toBe(true);
    expect(usesPytest(project({ 'pyproject.toml': '[project.optional-dependencies]\ntest = [\n  "pytest>=8",\n]\n' }))).toBe(true);
    expect(usesPytest(project({ 'requirements-test.txt': 'pytest\n' }))).toBe(true);
  });

  it('is not found from a comment or another tool naming pytest', () => {
    expect(usesPytest(project({ 'pyproject.toml': '# tests run with pytest in CI\n[project]\nname = "x"\n' }))).toBe(false);
    expect(usesPytest(project({ 'pyproject.toml': '[[tool.mypy.overrides]]\nmodule = ["pytest"]\nignore_missing_imports = true\n' }))).toBe(false);
    expect(usesPytest(project({ 'requirements.txt': '# pytest is not used here\nrequests\n' }))).toBe(false);
    expect(usesPytest(project({ 'pyproject.toml': '[[tool.mypy.overrides]]\nmodule = [\n  "pytest",\n]\n' }))).toBe(false);
    expect(usesPytest(project({ 'pyproject.toml': '[tool.ruff.lint.isort]\nknown-third-party = ["pytest"]\n' }))).toBe(false);
  });
});
