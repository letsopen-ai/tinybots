// Conventional Commits rules for tinybots.
//
// The CI "Conventional Commits" job lints the pull request title as the future
// squash subject (`<title> (#<PR number>)`, matching GitHub's suffix) and every
// commit in the pull request. A push to main lints only the landing commit,
// because older main history still contains legacy non-conventional titles.
//
// Based on @commitlint/config-conventional. The adaptations are deliberate:
//   - header-max-length is 120 instead of 100: recent titles in this repository
//     have reached 108 characters and are still readable in the squash log.
//     PR titles are checked with the ` (#N)` squash suffix already appended, so
//     the 120-character budget covers the real landing header on main.
//   - body and footer line length are not enforced: GitHub squash commits and
//     PR descriptions often arrive as one long paragraph per change. The
//     header still has to be a valid conventional commit, and bodies are still
//     parsed for BREAKING CHANGE footers.
//
// conventional-changelog-conventionalcommits is a direct devDependency because
// config-conventional uses it as parserPreset. It is ESM-only, and under
// pnpm's strict node_modules layout commitlint only finds it from the project
// root when it is a direct dependency.
import conventional from "@commitlint/config-conventional";

export default {
  ...conventional,
  rules: {
    ...conventional.rules,
    "header-max-length": [2, "always", 120],
    "body-max-line-length": [0, "always", 100],
    "footer-max-line-length": [0, "always", 100],
  },
};
