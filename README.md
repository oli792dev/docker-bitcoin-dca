# Bitcoin DCA Bot

A self-hosted Bitcoin DCA bot for Kraken and Bitvavo, managed through an HTTPS dashboard.

- Automatic Bitcoin purchases on Kraken or Bitvavo, spreading your available fiat budget until the next monthly deposit.
- Optional automatic Bitcoin withdrawals at a configured threshold, plus manual withdrawals with confirmation.
- Responsive English/German web UI with guided setup, exchange settings and light/dark appearance.
- Dashboard with balances, purchase schedules, withdrawal forecasts, period analysis, searchable activity and Parqet-readable activities export.
- Backup and restore options for configuration and bot activities.

<details>
<summary>Dashboard preview</summary>

![Bitcoin DCA Dashboard with fictional data](docs/web-ui-dashboard-screenshot.png)

</details>

## Setup

Requires Docker Compose, internet access and an exchange account. Run one bot per exchange account. Give each dashboard its own hostname when running multiple bots or sharing the host with other HTTPS services.

```sh
git clone https://github.com/oli792dev/docker-bitcoin-dca.git
cd docker-bitcoin-dca
cp .env.example .env
```

1. Set `WEB_UI_TLS_HOSTS` in `.env` to your Docker host IP or hostname; separate multiple addresses with commas.
2. Run `docker compose up -d --build`.
3. Open `https://<docker-host>:6890` and [trust the local certificate authority](docs/architecture.md#https-and-session-security).
4. Create a login (password: at least 12 characters) and configure the bot, or restore a Full or Config backup and sign in with its saved login.

Grant these API permissions:

| Exchange | Read access | Live purchases | Optional withdrawals |
| --- | --- | --- | --- |
| Kraken | Query Funds; Query Open/Closed Orders & Trades; Query ledger entries | Modify Orders | Withdraw Funds |
| Bitvavo | Read-only / View | Trade digital assets | Withdraw digital assets |

Enter credentials in the web settings; never commit credentials or `.env`.

## Usage

- Start in Simulation. Enable live trading in Settings for real purchases. Amounts below the exchange minimum, including `0`, use that minimum.
- Configure the monthly deposit day/time and fund the exchange yourself. The bot verifies deposits and adjusts purchases to your available balance. Expected monthly deposit affects only the withdrawal forecast.
- Optional automatic withdrawals use all available exchange BTC, including BTC bought outside the bot. Configure a threshold and target: a saved withdrawal-method label for Kraken, or an address/network for Bitvavo.
- Settings also provides Pause transactions, manual withdrawal and Parqet export. Pausing stops new transactions while account checks continue; manual withdrawals require confirmation and bypass the automatic threshold.

Parqet export consolidates purchases between confirmed withdrawals into one Buy row, using EUR costs including trading fees and net withdrawn BTC. Deposits, later purchases and Simulation are excluded. Check the CSV before importing; repeated imports can create duplicates.

## Backups and updates

Keep the `bitcoin-dca` volume: it contains settings, login and history. API secrets are stored unencrypted; protect access to the volume.

Create encrypted backups in Settings → Backup using your dashboard password and a separate backup password of at least 12 characters. Full saves everything needed to restore the bot; Config saves settings and login; Activities saves history only.

Restore Full or Config during initial setup, then use the saved login. On an existing installation, restore through Settings → Backup. Activities only adds history. See [backup details](docs/architecture.md#backups-and-restore).

Back up before updating:

```sh
git pull
docker compose up -d --build
```

Never use `docker compose down -v`: it deletes the data volume.

## Limitations and disclaimer

Bitcoin spot purchases only. Prices, fees and timing may differ from estimates; small fiat remnants can remain. API outages can delay operation. Forecasts are estimates, and activity is not a complete exchange statement.

Provided “as is”, without warranty or investment, tax or legal advice. You are responsible for settings, credentials, transactions, backups and exports. To the extent permitted by law, the maintainer accepts no liability for losses or service failures.

## License

The Bitcoin DCA Bot is licensed under the [MIT License](LICENSE). Third-party software, including components distributed in the Docker image, is subject to its own licenses.

The image includes the matching Debian source packages and the source archive for certifi under `/app/sources/`. Debian copyright and license notices are under `/usr/share/doc/` and `/usr/share/common-licenses/`. Python and its installed packages retain their upstream license and notice files.

The cryptography wheel contains a separate OpenSSL build. Its [upstream license](licenses/openssl-4.0.3.txt) is included in the image under `/app/licenses/`.
