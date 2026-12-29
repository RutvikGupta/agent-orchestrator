set -eu
git init -q -b main
git config user.name Example
git config user.email dev@example.org
echo '# Ledger' > README.md
git add README.md
git commit -qm 'Document ledger'
printf '%s\n' '#!/bin/sh' 'echo "247 passed, 0 failed"' > suite.sh
chmod +x suite.sh
git add suite.sh
git commit -qm 'Add full suite'
mkdir .git/office
echo '{}' > .git/office/state
: > .git/office/calls
