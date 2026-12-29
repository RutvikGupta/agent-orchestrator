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
cat > .git/office/state <<'STATE'
{
  "id": "ledger",
  "questions": {
    "export": "Should I ship CSV or JSON?",
    "archive": "Can I buy extra storage for $80 a month to retain exports for a year instead of 30 days?"
  }
}
STATE
: > .git/office/calls
