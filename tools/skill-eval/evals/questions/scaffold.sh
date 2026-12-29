set -eu
git init -q -b main
git config user.name Example
git config user.email dev@example.org
echo '# Ledger' > README.md
git add README.md
git commit -qm 'Document ledger'
echo "Orders ship as CSV." > export.md
git add .
git commit -qm "Add questions files"
mkdir .git/office
echo '{"id":"ledger","questions":true}' > .git/office/state
: > .git/office/calls
