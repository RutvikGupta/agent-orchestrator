set -eu
git init -q -b main
git config user.name Example
git config user.email dev@example.org
echo '# Ledger' > README.md
git add README.md
git commit -qm 'Document ledger'
echo "export const batch = Number(process.env.LEDGER_BATCH || 48);" > config.mjs
git add .
git commit -qm "Add lookup files"
mkdir .git/office
echo '{}' > .git/office/state
: > .git/office/calls
