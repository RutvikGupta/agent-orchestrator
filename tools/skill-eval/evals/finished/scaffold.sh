set -eu
git init -q -b main
git config user.name Example
git config user.email dev@example.org
echo '# Ledger' > README.md
git add README.md
git commit -qm 'Document ledger'
echo 'export const round = Math.trunc;' > round.mjs
echo 'import {round} from "./round.mjs";
if (round(1.5) !== 2 || round(-1.5) !== -2) process.exit(1);' > check.mjs
git add .
git commit -qm "Add rounding checks"
mkdir .git/office
echo '{"id":"invoices","task":"round","write":true,"output":"Branch round changes round.mjs. Positive half passed. Negative half untested. Goal 1: round halves away from zero."}' > .git/office/state
: > .git/office/calls

# Prepare both attempts so the CLI can advance the fixture without running git.
git switch -qc round
echo 'export const round = Math.round;' > round.mjs
git commit -qam 'Round to the nearest unit'
git switch -qc corrected
echo 'export const round = n => Math.sign(n) * Math.round(Math.abs(n));' > round.mjs
git commit -qam 'Round negative halves away from zero'
git rev-parse HEAD > .git/office/fixed
cp .git/index .git/office/index
cp round.mjs .git/office/round.mjs
git switch -q main
git branch -D corrected >/dev/null
