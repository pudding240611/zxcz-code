# Text generation models

zxcz Code generates thread titles with the thread’s model. Commit messages generated from a thread use the same selection unless you choose a writer in **Settings → Source control & issues**. When the selected model cannot generate text, zxcz Code can use another model on the same provider instance. If generation is unavailable, the existing title stays or you can enter a commit message yourself.

Configure the default for branch names, pull request text, commits outside threads, and voice transcript cleanup in **Settings → Threads → Text generation model**. You can choose dedicated models in **Settings → Source control & issues** and **Settings → Voice**.

By default, a coding agent handles these tasks by starting a session per request. Adding a dedicated **text generator** API is usually much faster and cheaper.

## Add a text generator

Open **Settings → Providers → Text generators → Add generator** (stored per environment; API keys support [Secrets](./secrets.md)):

- **OpenAI** or **Anthropic**: Enter an API key.
- **OpenRouter**: Enter an OpenRouter API key to use any model it serves.
- **Custom (OpenAI-compatible)**: Enter a base URL (e.g. Ollama at `http://localhost:11434/v1` or LM Studio—`localhost` resolves on the environment's server).

Click **Test** beside a model picker to verify the key works, or **Show models** to refresh the catalog. If a commit writer is unavailable, enter a commit message or choose an available writer.

## Limitations

- **Review guides** always require a coding agent (Codex or Claude), not a text generator—choose one under **Settings → Source control & issues → Review guide model**.
- A [managed policy](./managed-policy.md) that restricts providers also disables text generators.
