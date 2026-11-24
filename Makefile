.PHONY: test lint

# Prettier gets explicit paths because the sandbox masks protected files at the repository root. Add new source
# paths here.
PRETTIER_PATHS := workflow-lean-architecture.html tests .claude-plugin plugins
SCRIPT := $(or $(TMPDIR),/tmp)/workflow-script.js

test:
	node --test tests/

lint:
	awk '/<script>/{f=1;next}/<\/script>/{f=0}f' workflow-lean-architecture.html > "$(SCRIPT)"
	test -s "$(SCRIPT)"
	node --check "$(SCRIPT)"
	prettier --check $(PRETTIER_PATHS)
