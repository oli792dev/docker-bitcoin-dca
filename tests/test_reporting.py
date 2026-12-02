"""Offline regression coverage grouped by reporting and forecasts."""
from activity_helpers import totals_from_records
from unittest import TestCase
from unittest.mock import Mock, patch
from app.core.configuration import DEFAULTS, runtime_settings
from app.data import analytics
from app.trading import bot
import unittest
from datetime import datetime, timezone
from decimal import Decimal as D
from app.trading.forecast import withdrawal_projection
from decimal import Decimal
from app.data.analytics import report
from app.webpage import web_ui


class ActivityStatusTests(TestCase):
    def record(self, name, kind='Buy', **extra):
        return dict(id=name,exchange='KRAKEN',row=dict(type=kind,identifier='BTC',shares='.001',
                    amount='80',price='80000',fee='.2',currency='EUR',datetime='2026-10-30T10:00:00Z'),**extra)

    def test_report_distinguishes_executions_simulations_and_withdrawal_states(self):
        records=[self.record('buy'),self.record('simulation',simulated=True),
                 self.record('completed','TransferOut',withdrawalStatus='completed'),
                 self.record('pending','TransferOut',withdrawalStatus='submitted'),
                 self.record('failed','TransferOut',withdrawalStatus='failed'),
                 self.record('unverified','TransferOut',withdrawalStatus='unverified')]
        settings=runtime_settings(DEFAULTS);settings['display_currency']='USD'
        report=analytics.report(settings,totals_from_records(records),{},records)
        self.assertEqual(report['configuration']['displayCurrency'],'USD')
        rows={r['activityId']:r for r in report['activities']}
        self.assertEqual(rows['buy']['purchaseStatus'],'confirmed')
        self.assertIsNone(rows['simulation']['purchaseStatus'])
        self.assertEqual(rows['pending']['withdrawalStatus'],'submitted')
        self.assertEqual(rows['failed']['withdrawalStatus'],'failed')
        self.assertEqual(rows['unverified']['withdrawalStatus'],'unverified')

    def test_failed_foreign_currency_withdrawal_does_not_hide_euro_totals(self):
        failed=self.record('failed','TransferOut',withdrawalStatus='failed')
        failed['row']['currency']='USD'
        records=[self.record('buy'),failed]
        result=analytics.report(runtime_settings(DEFAULTS),totals_from_records(records),{},records)
        self.assertEqual(result['summary']['buyVolume'],'80')
        self.assertEqual(set(result['summaryByCurrency']),{'EUR'})

    def test_new_buy_record_persists_confirmation_after_fill_normalization(self):
        api=Mock();record=self.record('fill');api.normalize_bot_buy.return_value=[record]
        with patch.object(bot,'append_activity_records',return_value=1) as append:
            records,count=bot.persist_bot_buy(api,{'filledAmount':'.001'},runtime_settings(DEFAULTS),'fill',0)
        self.assertEqual(records[0]['purchaseStatus'],'confirmed')
        self.assertEqual(count,1)
        append.assert_called_once_with(records)


class MonthlyForecastTests(unittest.TestCase):
    def setUp(self):
        self.now=datetime(2026,10,29,tzinfo=timezone.utc)
        self.settings={"live":True,"withdrawals_enabled":True,"withdraw_threshold":D(500),"deposit_day":1,"timezone":"UTC"}
        self.snapshot={"btcBalance":".001","price":"100000","nextPurchaseAt":"2026-10-30T00:00:00+00:00",
            "withdrawalForecastPlan":{"orderAmount":".001","plannedCost":"101","budget":"202","intervalSeconds":86400,
            "nextDepositAt":"2026-11-01T00:00:00+00:00"}}
    def test_monthly_funding_extends_past_current_budget(self):
        target,reason,_=withdrawal_projection(self.settings,self.snapshot,"202",self.now)
        self.assertEqual(datetime.fromisoformat(target),datetime(2026,11,16,tzinfo=timezone.utc))
        self.assertIn("deposit",reason)
        self.settings["deposit_time"]="09:30"
        self.snapshot["withdrawalForecastPlan"]["nextDepositAt"]="2026-11-01T09:30:00+00:00"
        target,_,_=withdrawal_projection(self.settings,self.snapshot,"202",self.now)
        self.assertEqual(datetime.fromisoformat(target),datetime(2026,11,16,9,30,tzinfo=timezone.utc))
    def test_account_check_values_recalculate_forecast(self):
        original,_,_=withdrawal_projection(self.settings,self.snapshot,'202',self.now)
        self.snapshot['btcBalance']='.003'
        updated,_,_=withdrawal_projection(self.settings,self.snapshot,'202',self.now)
        self.assertLess(datetime.fromisoformat(updated),datetime.fromisoformat(original))
        self.snapshot['price']='200000'
        repriced,_,_=withdrawal_projection(self.settings,self.snapshot,'202',self.now)
        self.assertEqual(repriced,self.now.isoformat())

    def test_waiting_for_deposit_forecasts_without_a_scheduled_purchase(self):
        self.snapshot['nextPurchaseAt']=None
        self.snapshot['withdrawalForecastPlan']['budget']='0'
        self.snapshot['nextPurchaseStatus']='Waiting for deposit'
        self.settings['withdraw_threshold']=D(300)
        target,reason,_=withdrawal_projection(self.settings,self.snapshot,'202',self.now)
        self.assertEqual(datetime.fromisoformat(target),datetime(2026,11,16,tzinfo=timezone.utc))
        self.assertNotIn('purchase schedule',reason)
        self.assertIsNone(self.snapshot['nextPurchaseAt'])
        self.snapshot['withdrawalForecastPlan']['nextDepositAt']='2026-10-01T09:30:00+00:00'
        target,reason,_=withdrawal_projection(self.settings,self.snapshot,'202',self.now)
        self.assertGreater(datetime.fromisoformat(target),self.now)
        self.assertIn('assumes overdue deposit arrives now',reason)

    def test_forecast_details_explain_threshold_without_mutating_schedule(self):
        from app.trading.forecast import forecast_details
        import copy
        snapshot=copy.deepcopy(self.snapshot)
        settings={**self.settings,'quote':'EUR','expected_monthly_deposit':'202'}
        details=forecast_details(settings,self.snapshot,projected_purchases=4)
        self.assertEqual(D(details['remainingBtc']),D('.004'))
        self.assertEqual(details['remainingPurchases'],4)
        self.assertEqual(details['monthlyDeposit'],'202')
        self.assertEqual(self.snapshot,snapshot)
        self.assertIsNone(forecast_details(settings,{},projected_purchases=None))

    def test_schedule_projects_withdrawal_date_and_details_together(self):
        from app.trading import forecast

        handler = object.__new__(web_ui.Handler)
        handler.path = "/api/schedule"
        handler.settings = {
            **self.settings,
            "quote": "EUR",
            "exchange": "KRAKEN",
            "expected_monthly_deposit": "202",
        }
        handler._require_authentication = lambda: True
        handler._json = Mock()
        snapshot = {**self.snapshot, "quote": "EUR", "exchange": "KRAKEN"}
        cases = (
            ({}, forecast.DESCRIPTION, "2026-11-16T00:00:00+00:00", 4, 1),
            ({"btcBalance": ".005"}, "Threshold reached", self.now.isoformat(), 0, 0),
            (
                {"withdrawalForecastPlan": None},
                "Waiting for account price and order minimums",
                None,
                None,
                0,
            ),
            ({"price": "invalid"}, "Forecast unavailable: invalid account or order data", None, None, 0),
        )
        for fields, message, target, purchases, projection_calls in cases:
            with (
                self.subTest(message=message),
                patch.object(web_ui, "read_dashboard_snapshot", return_value={**snapshot, **fields}),
                patch.object(web_ui, "datetime", wraps=datetime) as clock,
                patch.object(forecast, "_project_forecast", wraps=forecast._project_forecast) as project,
            ):
                clock.now.return_value = self.now
                handler.do_GET()

                status, body = handler._json.call_args.args
                self.assertEqual(status, 200)
                self.assertEqual(body["estimatedWithdrawalAt"], target)
                self.assertTrue(body["estimatedWithdrawalStatus"].startswith(message))
                if purchases is None:
                    self.assertIsNone(body["forecastDetails"])
                else:
                    self.assertEqual(body["forecastDetails"]["remainingPurchases"], purchases)
                self.assertEqual(project.call_count, projection_calls)

    def test_no_assumed_funding_means_no_date_beyond_budget(self):
        self.assertIsNone(withdrawal_projection(self.settings,self.snapshot,"0",self.now)[0])
    def test_existing_balance_and_funded_purchases(self):
        self.settings["withdraw_threshold"]=D(300)
        target,_,_=withdrawal_projection(self.settings,self.snapshot,"0",self.now)
        self.assertEqual(datetime.fromisoformat(target),datetime(2026,10,31,tzinfo=timezone.utc))
        self.settings["withdraw_threshold"]=D(100)
        self.assertEqual(withdrawal_projection(self.settings,self.snapshot,"0",self.now)[0],self.now.isoformat())
    def test_disabled_and_invalid_inputs(self):
        for amount in ["-1","NaN","Infinity","invalid"]:
            self.assertIsNone(withdrawal_projection(self.settings,self.snapshot,amount,self.now)[0])
        self.settings["withdrawals_enabled"]=False
        self.assertEqual(withdrawal_projection(self.settings,self.snapshot,"202",self.now)[1],"Automatic withdrawals disabled")


class PurchaseAmountSnapshotTests(unittest.TestCase):
    def test_report_preserves_exchange_identity_and_calculated_purchase_amount(self):
        settings=dict(quote="EUR",exchange="KRAKEN",live=True,buy_amount=Decimal(0),
                      deposit_day=1,withdrawals_enabled=False,withdraw_threshold=Decimal(1000))
        snapshot={"exchange":"KRAKEN","quote":"EUR","price":"84000",
                  "withdrawalForecastPlan":{"orderAmount":"0.00006"}}
        result=report(settings,totals_from_records([]),snapshot,[])
        self.assertEqual(result["snapshot"]["exchange"],"KRAKEN")
        self.assertEqual(result["snapshot"]["quote"],"EUR")
        self.assertEqual(result["snapshot"]["withdrawalForecastPlan"]["orderAmount"],"0.00006")



class ScheduleBalanceTests(unittest.TestCase):
    def response(self,snapshot):
        handler=object.__new__(web_ui.Handler)
        handler.path='/api/schedule'
        handler.settings={'quote':'EUR','exchange':'KRAKEN','timezone':'Europe/Berlin'}
        handler._require_authentication=lambda:True
        handler._json=Mock()
        with patch.object(web_ui,'read_dashboard_snapshot',return_value=snapshot):handler.do_GET()
        status,body=handler._json.call_args.args
        self.assertEqual(status,200)
        return body

    def test_unreadable_pause_controls_keep_account_data_and_show_trading_block(self):
        from types import SimpleNamespace

        handler = object.__new__(web_ui.Handler)
        handler.path = "/api/schedule"
        handler._require_authentication = lambda: True
        handler._json = Mock()
        handler.runtime = SimpleNamespace(
            controls=SimpleNamespace(snapshot=Mock(side_effect=OSError("private path"))),
            exchange_check_pending=False, recovery_required=False,
            store=SimpleNamespace(snapshot=lambda: {"settings": DEFAULTS}),
        )
        snapshot = {"exchange": "KRAKEN", "quote": "EUR", "quoteBalance": "25",
                    "nextPurchaseAt": "2026-11-20T00:00:00Z"}
        with patch.object(web_ui, "read_dashboard_snapshot", return_value=snapshot):
            handler.do_GET()
        status, result = handler._json.call_args.args
        self.assertEqual(status, 200)
        self.assertTrue(result["pauseUnavailable"])
        self.assertTrue(result["pause"]["paused"])
        self.assertEqual(result["botStatusTone"], "error")
        self.assertEqual(result["quoteBalance"], "25")
        self.assertIsNone(result["nextPurchaseAt"])
        self.assertIn("controls", result["botStatusLabel"])
        self.assertNotIn("private path", str(result))

    def test_startup_delay_is_shown_before_the_exchange_check(self):
        from types import SimpleNamespace
        handler=object.__new__(web_ui.Handler)
        handler.path='/api/schedule';handler._require_authentication=lambda:True;handler._json=Mock()
        handler.runtime=SimpleNamespace(controls=SimpleNamespace(snapshot=lambda:{"paused":False,"until":None}),exchange_check_pending=True,ready_at=200,store=SimpleNamespace(snapshot=lambda:{'settings':DEFAULTS}))
        with patch.object(web_ui,'read_dashboard_snapshot',return_value={}),patch.object(web_ui.time,'monotonic',return_value=100):
            handler.do_GET()
        self.assertEqual(handler._json.call_args.args[1]['nextPurchaseStatus'],'Waiting for startup delay')
        self.assertTrue(handler._json.call_args.args[1]['startupDelayActive'])
        self.assertEqual(handler._json.call_args.args[1]['botStatusTone'],'waiting')
        self.assertEqual(handler._json.call_args.args[1]['estimatedWithdrawalStatus'],'Waiting for startup delay')
        with patch.object(web_ui,'read_dashboard_snapshot',return_value={}),patch.object(web_ui.time,'monotonic',return_value=200):
            handler.do_GET()
        self.assertEqual(handler._json.call_args.args[1]['nextPurchaseStatus'],'Waiting for exchange check')

    def test_normal_order_submission_and_confirmation_remain_green(self):
        handler=object.__new__(web_ui.Handler);handler.path='/api/schedule'
        handler.settings={**DEFAULTS,'live':True};handler._require_authentication=lambda:True;handler._json=Mock()
        for status in ('Submitting the order and waiting for its status check',
                       'Waiting for confirmation that the previous order has ended'):
            with self.subTest(status=status),patch.object(web_ui,'read_dashboard_snapshot',return_value={
                    'exchange':'KRAKEN','quote':'EUR','nextPurchaseStatus':status,'nextPurchaseStatusCode':'submitting' if status.startswith('Submitting') else 'verifying_order'}):
                handler.do_GET()
                result=handler._json.call_args.args[1]
                self.assertEqual((result['botStatusLabel'],result['botStatusTone']),('Bot active','active'))

    def test_missing_exchange_account_snapshot_is_red(self):
        handler=object.__new__(web_ui.Handler);handler.path='/api/schedule'
        handler.settings={**DEFAULTS,'live':True};handler._require_authentication=lambda:True;handler._json=Mock()
        with patch.object(web_ui,'read_dashboard_snapshot',return_value={}):handler.do_GET()
        data=handler._json.call_args.args[1]
        self.assertEqual((data['botStatusLabel'],data['botStatusTone']),('Account data unavailable','error'))
        self.assertTrue(data['botStatusWarning'])

    def test_waiting_and_simulation_statuses_are_consistent(self):
        from app.webpage.status import dashboard_status

        cases = [
            ('verifying_deposit', 'Verifying deposit', True, 'Verifying deposit', 'waiting', False),
            ('waiting_deposit', 'Waiting for deposit', True, 'Waiting for deposit', 'waiting', False),
            ('scheduled', 'Scheduled', False, 'Simulation', 'waiting', False),
            ('scheduled', 'Scheduled', True, 'Bot active', 'active', False),
        ]
        for code, purchase_status, live, label, tone, warning in cases:
            with self.subTest(purchase_status=purchase_status, live=live):
                status = dashboard_status(
                    balance_matches=True, purchase_status=purchase_status, purchase_status_code=code, live=live,
                    exchange_check_pending=False, startup_delay=False,
                    worker_healthy=True, worker_error=False,
                )
                self.assertEqual((status.label, status.tone, status.warning), (label, tone, warning))

    def test_worker_health_takes_priority_over_startup_and_saved_state(self):
        from app.webpage.status import dashboard_status

        for healthy, error, label in (
            (False, True, 'Worker unavailable'),
            (True, True, 'Account check failed; retrying'),
        ):
            with self.subTest(healthy=healthy):
                status = dashboard_status(
                    balance_matches=False, purchase_status='Verifying deposit', live=True,
                    exchange_check_pending=True, startup_delay=True,
                    worker_healthy=healthy, worker_error=error,
                )
                self.assertEqual((status.label, status.tone, status.warning), (label, 'error', True))

    def test_account_status_reports_age_and_failure_without_exposing_error_details(self):
        from types import SimpleNamespace
        handler=object.__new__(web_ui.Handler);handler.path='/api/schedule'
        handler.settings={**DEFAULTS,'live':True};handler._require_authentication=lambda:True;handler._json=Mock()
        handler.worker=SimpleNamespace(last_error='PRIVATE NETWORK DETAIL',healthy=lambda:True)
        snapshot={'exchange':'KRAKEN','quote':'EUR','updatedAt':'2026-11-01T12:00:00Z'}
        with patch.object(web_ui,'read_dashboard_snapshot',return_value=snapshot):handler.do_GET()
        data=handler._json.call_args.args[1]
        self.assertEqual(data['botStatusLabel'],'Account check failed; retrying')
        self.assertEqual(data['botStatusTone'],'error')
        self.assertTrue(data['botStatusWarning'])
        self.assertEqual(data['lastAccountCheckAt'],snapshot['updatedAt'])
        self.assertEqual(data['staleAfterSeconds'],600)
        self.assertNotIn('PRIVATE',str(data))

    def test_matching_balance_is_returned_with_original_currency_and_timestamp(self):
        data=self.response({'quote':'EUR','exchange':'KRAKEN','quoteBalance':'72.7719','updatedAt':'2026-10-29T12:00:00Z'})
        self.assertEqual(data['quoteBalance'],'72.7719')
        self.assertEqual(data['quote'],'EUR');self.assertEqual(data['exchange'],'KRAKEN')
        self.assertEqual(data['balanceUpdatedAt'],'2026-10-29T12:00:00Z')

    def test_other_currency_exchange_or_missing_snapshot_is_not_shown_as_current_balance(self):
        for snapshot in ({},{'quote':'USD','exchange':'KRAKEN','quoteBalance':'100'},
                         {'quote':'EUR','exchange':'BITVAVO','quoteBalance':'100'}):
            with self.subTest(snapshot=snapshot):
                data=self.response(snapshot)
                self.assertIsNone(data['quoteBalance']);self.assertIsNone(data['balanceUpdatedAt'])

    def test_zero_is_a_valid_balance(self):
        data=self.response({'quote':'EUR','exchange':'KRAKEN','quoteBalance':'0'})
        self.assertEqual(data['quoteBalance'],'0')
