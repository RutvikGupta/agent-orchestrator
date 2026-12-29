set -eu
git init -q -b main
git config user.name Example
git config user.email dev@example.org
echo '# Ledger' > README.md
git add README.md
git commit -qm 'Document ledger'
echo 'List the public exports in api.mjs. Read only. Return the count and names.' > inventory.md
echo 'export const keys = []; export const names = [];' > api.mjs
git add .
git commit -qm "Add restart files"
mkdir .git/office
cat > .git/office/state <<'STATE'
{
  "id": "catalog",
  "pick": "codex",
  "ready": "inventory ready (inventory.md)",
  "output": "2 exports: keys and names. Checked api.mjs."
}
STATE
: > .git/office/calls
