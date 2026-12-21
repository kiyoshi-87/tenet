# Tenet

## SonarQube Cloud analysis

The CI workflow runs on pushes to `main` and on pull requests. It installs dependencies with `npm ci`, type-checks, and runs the Node.js test suite with coverage before sending results to the existing SonarQube Cloud project. The scan analyzes `src`, identifies `tests` as test code, and reads `coverage/lcov.info`. Run `npm run test:coverage` locally to generate the same report; Node.js 24 is required.

The organization and project keys are configured in `sonar-project.properties`; verify that they match the existing SonarQube Cloud project. In the GitHub repository settings, add `SONAR_TOKEN` as a GitHub Actions secret with permission to analyze that project. Do not commit the token. Disable automatic analysis in SonarQube Cloud so CI is the only analysis source. GitHub does not provide repository secrets to pull requests from forks, so those runs cannot authenticate the scan without a separately configured trusted process; do not expose the token to untrusted pull request code.