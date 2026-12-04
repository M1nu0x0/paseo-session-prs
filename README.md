# Session PRs

A [Paseo](https://paseo.sh) plugin that lists the GitHub pull requests and issues each agent session touched, and can ask the agent to fix failing CI, merge conflicts and review comments. See [OVERVIEW.md](OVERVIEW.md) for what it does.

## Requirements

- Paseo 0.18.2 or newer
- [`gh`](https://cli.github.com) signed in on the machine that runs the Paseo daemon

## Install

```sh
paseo plugin install git:M1nu0x0/paseo-session-prs
```

Set `PASEO_CLI` if the plugin cannot find the `paseo` command.

## Develop

```sh
npm install
npm test
npm run typecheck
```

## License

[MIT](LICENSE)
