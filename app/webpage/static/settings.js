const {t,locale}=typeof DCA_I18N!=="undefined"?DCA_I18N:{t:value=>value,locale:"en-GB"};

const initial=__INITIAL__, $=id=>document.getElementById(id);let pending=null;
const pauseState={known:!initial.pauseUnavailable,recovery:!!initial.recoveryRequired,initial:!!initial.pause?.paused};
$('pauseTransactions').checked=pauseState.initial;
function connectionMessage(text,error=false){$('connectionStatus').textContent=t(text);$('connectionStatus').classList.toggle('is-error',error)}
const fieldErrors=new Map();
function clearFieldError(input){
 const error=fieldErrors.get(input.id);if(!error)return;
 input.removeAttribute?.('aria-invalid');input.setAttribute('aria-invalid','false');
 const described=(input.getAttribute?.('aria-describedby')||input['aria-describedby']||'').split(' ').filter(id=>id&&id!==error.id);
 input.setAttribute('aria-describedby',described.join(' '));error.hidden=true;error.textContent='';fieldErrors.delete(input.id);
 updateFieldSummary();
}
function updateFieldSummary(){
 const summary=$('settingsErrors');summary.replaceChildren();summary.hidden=fieldErrors.size<2;
 if(summary.hidden)return;
 const caption=document.createElement('span');caption.textContent=t('Please check the highlighted fields.');summary.append(caption);
 for(const [field] of fieldErrors){
  const input=$(field),owner=settingsTabs.find(tab=>tab.panel.contains(input)),link=document.createElement('a');
  link.href='#'+field;link.textContent=input.labels?.[0]?.textContent||$(field+'Label')?.textContent||field.replaceAll('_',' ');
  link.addEventListener('click',event=>{event.preventDefault();activateSettingsTab(owner?.id||(['username','current_password','password','passwordConfirm'].includes(field)?'dashboardOptions':'botConfiguration'));input.focus();input.scrollIntoView?.({block:'center'})});summary.append(link);
 }
}
function message(text,error=false,field=null){
 $('status').textContent=t(text);$('status').classList.toggle('error',error);
 if(!error||!field||!$(field))return;
 const input=$(field);let output=$(field+'Error');
 if(!output){output=document.createElement('small');output.id=field+'Error';output.className='field-error';output.setAttribute('role','alert');input.parentElement?.append(output)}
 output.hidden=false;output.textContent=t(text);fieldErrors.set(field,output);input.setAttribute('aria-invalid','true');
 const described=input.getAttribute?.('aria-describedby')||input['aria-describedby']||'';
 input.setAttribute('aria-describedby',[...new Set([...described.split(' ').filter(Boolean),output.id])].join(' '));
 const owner=settingsTabs.find(tab=>tab.panel.contains(input));
 // Login credentials are nested under Dashboard; the remaining owner is found in the DOM.
 activateSettingsTab(owner?.id||(['username','current_password','password','passwordConfirm'].includes(field)?'dashboardOptions':'botConfiguration'));
 $('status').textContent='';$('status').classList.toggle('error',false);updateFieldSummary();
 input.focus();input.scrollIntoView?.({block:'center'});
}

async function request(path,body){const r=await fetch(path,{method:'POST',headers:{'Content-Type':'application/json','X-DCA-Action':'settings'},body:JSON.stringify(body)});const d=await r.json();if(!r.ok){const error=Error(d.error||'Request failed');error.field=path==='/api/setup/account'?({username:'newUsername',password:'newPassword'}[d.field]||d.field):d.field;throw error;}return d}
function exchangeChanged(){return $('exchange').value!==(initial.settings.exchange||'KRAKEN')}
function exchangeName(){return $('exchange').value==='KRAKEN'?'Kraken':'Bitvavo'}
function updateExchangeGuidance(){
 const changed=exchangeChanged(),name=exchangeName();
 $('exchangePermissionsHint').textContent=t($('exchange').value==='KRAKEN'?
  'Required API permissions for Kraken: Query Funds, Query Open/Closed Orders & Trades and Query ledger entries. For live trading: Modify Orders. For withdrawals: Withdraw Funds.':
  'Required API permissions for Bitvavo: Read-only / View access and Trade digital assets. For withdrawals: Withdraw digital assets.');
 $('exchangeSwitchHint').hidden=!changed;
 $('exchangeSwitchHint').textContent=t(changed?'Switching to '+name+' requires entering its API key and API secret again. Enter the keys below and review the withdrawal target.':'');
 for(const prefix of ['kraken','bitvavo'])for(const part of ['key','secret']){const input=$(prefix+'_api_'+part),active=prefix===$('exchange').value.toLowerCase();input.required=changed&&active;input.placeholder=!changed&&initial.settings[input.id+'_configured']?'••••••••':'';$(input.id+'Hint').textContent=t(changed&&active?'Required for '+name:(initial.settings[input.id+'_configured']?'Saved · leave empty to keep':'Not configured'))}
}
function updatePurchaseCurrencyLabel(){$('withdraw_thresholdLabel').textContent=t('Automatic withdrawal threshold ('+($('quote').value||'EUR')+')');$('expected_monthly_depositLabel').textContent=t('Expected monthly deposit ('+($('quote').value||'EUR')+')')}
function selectedExchange(){const kraken=$('exchange').value==='KRAKEN';for(const prefix of ['kraken','bitvavo'])for(const part of ['key','secret'])$(prefix+'_api_'+part).parentElement.hidden=(prefix==='kraken')!==kraken;$('krakenTarget').hidden=!kraken;$('bitvavoTarget').hidden=kraken;$('bitvavoNetwork').hidden=kraken;$('quote').options[1].disabled=!kraken;if(!kraken)$('quote').value='EUR';updateExchangeGuidance();updatePurchaseCurrencyLabel()}
function exchangeCredentialsReady(){if(!exchangeChanged())return true;const prefix=$('exchange').value.toLowerCase();if(!$(prefix+'_api_key').value.trim()||!$(prefix+'_api_secret').value.trim()){activateSettingsTab('exchangeConnection');connectionMessage('Enter '+exchangeName()+' API key and API secret before testing or saving.',true);return false}return true}

for(const prefix of ['kraken','bitvavo'])for(const part of ['key','secret']){const key=prefix+'_api_'+part,field=document.createElement('div'),label=document.createElement('label'),input=document.createElement('input'),hint=document.createElement('small');label.htmlFor=key;label.textContent=t(prefix[0].toUpperCase()+prefix.slice(1)+' API '+part);input.id=key;input.type='password';input.autocomplete='off';input.autocapitalize='none';input.spellcheck=false;hint.id=key+'Hint';hint.className='hint';hint.textContent=t(initial.settings[key+'_configured']?'Saved · leave empty to keep':'Not configured');input.setAttribute('aria-describedby',hint.id+' exchangePermissionsHint');input.dataset.setting='';field.className='setting-row';field.append(label,input,hint);$('credentials').append(field)}
const fields=[
 ['buy_amount','BTC per purchase (0 = exchange minimum)','0','any',null,'Amounts below exchange minimum are not applied.'],
 ['startup_delay_seconds','Startup delay (seconds)','0','1','86400','Wait before the first account check after startup.'],
 ['deposit_day','Deposit day (day of month)','1','1','31','Short months use their last day. Does not transfer money.'],
 ['deposit_time','Deposit time','00:00','60','23:59','Expected local deposit time for purchase planning.'],
 ['expected_monthly_deposit','Expected monthly deposit (purchase currency)','0','0.01',null,'Forecast only; assumes deposits on this day and time.'],
 ['check_interval_seconds','Account check interval (minutes)','1','any','1440','Refresh balances, prices, purchase and withdrawal schedules.'],
 ['order_status_check_seconds','Open order check interval (seconds)','1','1','3600','Recheck pending orders; new purchases wait for confirmation.'],
 ['withdraw_threshold','Automatic withdrawal threshold (purchase currency)','0.01','any',null,'All available exchange BTC, valued in the purchase currency.']
];
const settingGroups={};
for(const [id,title] of [['purchase','Purchases'],['deposit','Deposits'],['withdrawal','Withdrawals'],['timing','Timing']]){
 const group=document.createElement('section'),heading=document.createElement('h3'),list=document.createElement('div');
 group.className='settings-group';heading.id=id+'GroupTitle';heading.textContent=t(title);group.setAttribute('aria-labelledby',heading.id);list.id=id+'GroupFields';list.className='setting-list';group.append(heading,list);$('purchaseFields').append(group);settingGroups[id]=list;
}
settingGroups.purchase.append($('liveTradingCard'),$('pauseCard'));settingGroups.withdrawal.append($('automaticWithdrawalsCard'));
const depositDateFields=document.createElement('div');depositDateFields.id='depositDateFields';depositDateFields.className='setting-pair';settingGroups.deposit.append(depositDateFields);
const fieldGroup={buy_amount:'purchase',deposit_day:'deposit',deposit_time:'deposit',expected_monthly_deposit:'deposit',withdraw_threshold:'withdrawal',startup_delay_seconds:'timing',check_interval_seconds:'timing',order_status_check_seconds:'timing'};
for(const [key,title,min,step,max,description] of fields){const field=document.createElement('div'),label=document.createElement('label'),input=document.createElement('input'),hint=document.createElement('small');field.className='setting-row';label.htmlFor=key;label.id=key+'Label';label.textContent=t(title);input.id=key;input.type=key==='deposit_time'?'time':'number';if(input.type==='number')input.inputMode=['buy_amount','withdraw_threshold','expected_monthly_deposit'].includes(key)?'decimal':'numeric';input.required=key!=='expected_monthly_deposit';input.dataset.setting='';input.min=min;input.step=step;if(max)input.max=max;hint.id=key+'Hint';hint.className='hint field-description';hint.textContent=t(description);input.setAttribute('aria-describedby',hint.id);field.append(label,input,hint);(['deposit_day','deposit_time'].includes(key)?depositDateFields:settingGroups[fieldGroup[key]]).append(field)}
const timezoneGroups=[
 ['Universal',[['UTC','UTC']]],
 ['Europe',[['Europe/Berlin','Berlin'],['Europe/London','London'],['Europe/Paris','Paris'],['Europe/Zurich','Zurich'],['Europe/Helsinki','Helsinki'],['Europe/Istanbul','Istanbul'],['Europe/Moscow','Moscow']]],
 ['Americas',[['America/New_York','New York'],['America/Chicago','Chicago'],['America/Denver','Denver'],['America/Los_Angeles','Los Angeles'],['America/Anchorage','Anchorage'],['Pacific/Honolulu','Honolulu'],['America/Toronto','Toronto'],['America/Mexico_City','Mexico City'],['America/Sao_Paulo','São Paulo'],['America/Argentina/Buenos_Aires','Buenos Aires']]],
 ['Africa',[['Africa/Cairo','Cairo'],['Africa/Lagos','Lagos'],['Africa/Johannesburg','Johannesburg']]],
 ['Asia',[['Asia/Dubai','Dubai'],['Asia/Kolkata','Kolkata'],['Asia/Bangkok','Bangkok'],['Asia/Singapore','Singapore'],['Asia/Shanghai','Shanghai'],['Asia/Tokyo','Tokyo'],['Asia/Seoul','Seoul']]],
 ['Oceania',[['Australia/Perth','Perth'],['Australia/Sydney','Sydney'],['Pacific/Auckland','Auckland']]]
];
const timezoneValues=new Set();for(const [region,zones] of timezoneGroups){const group=document.createElement('optgroup');group.label=t(region);for(const [value,label] of zones){const option=document.createElement('option');option.value=value;option.textContent=t(label+' ('+value+')');group.append(option);timezoneValues.add(value)}$('timezone').append(group)}
const savedTimezone=initial.settings.timezone;if(typeof savedTimezone==='string'&&!timezoneValues.has(savedTimezone)){const option=document.createElement('option');option.value=savedTimezone;option.textContent=t(savedTimezone+' (saved timezone)');$('timezone').append(option)}
for(const input of document.querySelectorAll('[data-setting]')){const v=initial.settings[input.id];if(v===undefined)continue;if(input.type==='checkbox')input.checked=v;else input.value=input.id==='check_interval_seconds'?v/60:v}
$('accountPanel').hidden=!initial.createAccount;$('settingsForm').hidden=initial.createAccount;if(document.body)document.body.classList.toggle('settings-active',!initial.createAccount);
const showCredentials=Boolean($('dashboardCredentials'));if(showCredentials)$('username').value=initial.username||'';if(!initial.complete){$('pageHeading').textContent=t('2. Configure your bot');$('back').hidden=true}
if(initial.embedded){
 document.body.classList.add('embedded');$('settingsNavigationHeading').hidden=true;$('back').hidden=true;$('pageHeading').hidden=true;
 document.addEventListener('keydown',event=>{if(event.key==='Escape'&&!$('review').open&&!$('discardDialog').open&&!$('backupReview').open){event.preventDefault();requestSettingsClose()}});
}
const settingsTabDefinitions=[['botConfiguration','Bot Configuration'],['exchangeConnection','Exchange'],['dashboardOptions','Dashboard'],['backupOptions','Backup']];
const settingsTabs=[];
const focusWithdrawals=initial.complete&&location.hash==='#withdrawals_enabled';
function activateSettingsTab(id,focus=false){
 if($('settingsContent'))$('settingsContent').scrollTop=0;
 if(initial.createAccount)return;
 if(initial.complete&&settingsTabs.some(item=>item.id===id)){try{localStorage.setItem('bitcoinDcaSettingsTab',id)}catch(e){}}
 for(const item of settingsTabs){const selected=item.id===id;item.panel.hidden=!selected;item.button.setAttribute('aria-selected',String(selected));item.button.tabIndex=selected?0:-1;if(selected){item.button.scrollIntoView?.({block:'nearest',inline:'nearest'});if(focus)item.button.focus()}}
}
$('settingsTabs').hidden=Boolean(initial.createAccount);
if(!initial.createAccount){
 for(const [id,label] of settingsTabDefinitions){
  const panel=$(id);if(!panel)continue;
  const button=document.createElement('button');button.type='button';button.id=id+'Tab';button.textContent=t(label);button.setAttribute('role','tab');button.setAttribute('aria-controls',id);
  panel.setAttribute('role','tabpanel');panel.setAttribute('aria-labelledby',button.id);
  button.addEventListener('click',()=>activateSettingsTab(id));
  button.addEventListener('keydown',event=>{const index=settingsTabs.findIndex(item=>item.id===id);let next;if(event.key==='ArrowRight')next=(index+1)%settingsTabs.length;else if(event.key==='ArrowLeft')next=(index-1+settingsTabs.length)%settingsTabs.length;else if(event.key==='Home')next=0;else if(event.key==='End')next=settingsTabs.length-1;else return;event.preventDefault();activateSettingsTab(settingsTabs[next].id,true)});
  settingsTabs.push({id,panel,button});$('settingsTabs').append(button);
 }
 let rememberedTab='botConfiguration';
 try{const saved=localStorage.getItem('bitcoinDcaSettingsTab');if(settingsTabs.some(item=>item.id===saved))rememberedTab=saved}catch(e){}
 activateSettingsTab(initial.complete?(focusWithdrawals?'botConfiguration':rememberedTab):'exchangeConnection');
 if(focusWithdrawals&&!initial.embedded)$('withdrawals_enabled').focus();
 let invalidTabOpened=false;
 $('settingsForm').addEventListener('invalid',event=>{if(invalidTabOpened)return;const item=settingsTabs.find(item=>item.panel.contains(event.target));if(item){activateSettingsTab(item.id);invalidTabOpened=true;setTimeout(()=>{invalidTabOpened=false},0)}},true);
}
$('quote').addEventListener('change',updatePurchaseCurrencyLabel);selectedExchange();$('exchange').addEventListener('change',()=>{for(const prefix of ['kraken','bitvavo'])for(const part of ['key','secret'])$(prefix+'_api_'+part).value='';connectionMessage('');selectedExchange()});
function values(){const result={};for(const input of document.querySelectorAll('[data-setting]')){if(input.id==='withdraw_threshold'&&input.disabled){result[input.id]=initial.settings.withdraw_threshold;continue}result[input.id]=input.id==='check_interval_seconds'?Math.round(Number(input.value)*60):input.type==='checkbox'?input.checked:input.type==='number'&&['deposit_day','startup_delay_seconds','check_interval_seconds','order_status_check_seconds','dashboard_refresh_seconds'].includes(input.id)?Number(input.value):input.value}return result}
$('accountForm').addEventListener('submit',async e=>{e.preventDefault();if($('newPassword').value!==$('confirmPassword').value){message('Passwords do not match.',true,'confirmPassword');return}const b=e.submitter;b.disabled=true;try{await request('/api/setup/account',{username:$('newUsername').value,password:$('newPassword').value});location.href='/settings'}catch(err){message(err.message,true,err.field)}finally{b.disabled=false}});
$('setupRestoreForm')?.addEventListener('submit',async event=>{
 event.preventDefault();
 const file=$('setupRestoreFile').files?.[0];if(!file)return;
 const button=$('setupRestoreSubmit'),accountButton=$('accountForm').querySelector('button'),status=$('setupRestoreStatus');
 button.disabled=true;accountButton.disabled=true;button.setAttribute('aria-busy','true');
 status.hidden=false;status.classList.toggle('is-error',false);status.textContent=t('Restoring backup…');
 try{
  const archive=await readBackupFile(file);
  await request('/api/setup/restore',{password:$('setupRestorePassword').value,archive});
  try{sessionStorage.setItem('bitcoinDcaRestoredBackup',file.name)}catch{}
  location.href='/';
 }catch(error){status.textContent=t(error.message);status.classList.toggle('is-error',true)}
 finally{button.disabled=false;accountButton.disabled=false;button.setAttribute('aria-busy','false');$('setupRestorePassword').value=''}
});
$('testConnection').addEventListener('click',async()=>{if(!exchangeCredentialsReady())return;const b=$('testConnection');b.disabled=true;b.ariaBusy='true';b.textContent=t('Testing…');connectionMessage('Testing connection…');try{const result=await request('/api/settings/test',values());connectionMessage(result.message);if(result.permissions){for(const [name,evidence] of Object.entries(result.permissions)){const line=document.createElement('span');line.style.display='block';line.textContent=t({funds:'Funds',orders:'Orders',history:'History',trade:'Trade',withdraw:'Withdraw'}[name])+': '+t(evidence.status)+' · '+t(evidence.evidence);$('connectionStatus').append(line)}}}catch(err){connectionMessage(err.message,true)}finally{b.disabled=false;b.ariaBusy='false';b.textContent=t('Test connection')}});
function needsPassword(){
 if(!initial.complete||!pending)return false;
 if(pending.password||pending.username&&pending.username!==initial.username)return true;
 const before=initial.settings,after=pending.settings;
 const protectedFields=['exchange','quote','kraken_api_key','kraken_api_secret','bitvavo_api_key','bitvavo_api_secret','kraken_withdraw_key','withdraw_address','withdraw_network','withdraw_threshold'];
 return protectedFields.some(key=>key in after&&after[key]!==before[key]&&(!key.includes('_api_')||String(after[key]).trim()!==''))||['live','withdrawals_enabled'].some(key=>after[key]===true&&!before[key]);
}
function renderReview(){
 $('passwordConfirmation').hidden=!needsPassword()||Boolean(pending.current_password);
 $('sensitivePassword').value='';$('passwordConfirmationError').textContent=t('');
 const before=initial.settings,after={...before,...pending.settings},rows=[];
 const apiKey=after.exchange==='KRAKEN'?'kraken_api_key':'bitvavo_api_key';
 $('rotationConfirmation').hidden=!(initial.complete&&before.exchange===after.exchange&&before.quote===after.quote&&before.live===after.live&&String(pending.settings[apiKey]??'').trim());
 $('sameExchangeAccount').checked=false;
 const number=value=>Number.isFinite(Number(value))?(locale==='de-DE'?Number(value).toLocaleString(locale,{maximumFractionDigits:20}):String(Number(value))):String(value??'');
 const enabled=value=>value?'Enabled':'Disabled';
 function add(name,oldValue,newValue,changed=oldValue!==newValue){const display=value=>['Dashboard username','Withdrawal target'].includes(name)?String(value||t('Not configured')):t(String(value||'Not configured'));rows.push({name,before:display(oldValue),after:display(newValue),changed:!initial.complete||changed})}
 add('Exchange',before.exchange,after.exchange);
 add('Purchase currency',before.quote,after.quote);
 for(const prefix of ['kraken','bitvavo'])for(const part of ['key','secret']){
  const key=prefix+'_api_'+part,entered=typeof pending.settings[key]==='string'&&pending.settings[key].trim()!=='';
  if(prefix!==after.exchange.toLowerCase()&&!entered)continue;
  const configured=Boolean(before[key+'_configured']),oldValue=configured?'Configured (hidden)':'Not configured';
  add((prefix==='kraken'?'Kraken':'Bitvavo')+' API '+part,oldValue,entered?'Will be updated (hidden)':oldValue,entered);
 }
 const target=settings=>settings.exchange==='KRAKEN'?'Kraken · '+(settings.kraken_withdraw_key||t('Not configured')):'Bitvavo · '+(settings.withdraw_address||t('Not configured'))+' · '+(settings.withdraw_network||'BTC');
 add('Withdrawal target',target(before),target(after));
 for(const [key,label] of [['buy_amount','BTC per purchase'],['deposit_day','Deposit day'],['deposit_time','Deposit time'],['expected_monthly_deposit','Expected monthly deposit'],['dashboard_refresh_seconds','Dashboard refresh interval'],['startup_delay_seconds','Startup delay'],['check_interval_seconds','Account check interval'],['order_status_check_seconds','Open order check interval'],['withdraw_threshold','Automatic withdrawal threshold']]){
  const format=(settings)=>key==='buy_amount'?(Number(settings[key])===0?'Exchange minimum':number(settings[key])+' BTC'):['withdraw_threshold','expected_monthly_deposit'].includes(key)?(settings[key]===''?t('Not configured'):number(settings[key])+' '+settings.quote):key==='check_interval_seconds'?number(settings[key]/60)+t(' minutes'):number(settings[key])+(key.endsWith('_seconds')?t(' seconds'):'');
  add(label,format(before),format(after));
 }
 add('Live trading',before.live?'Live':'Simulation',after.live?'Live':'Simulation');
 add('Pause transactions',enabled(pauseState.initial),enabled('pause'in pending?pending.pause:pauseState.initial));
 for(const [key,label] of [['withdrawals_enabled','Automatic withdrawals'],['manual_withdrawal_enabled','Manual withdrawals'],['parqet_enabled','Parqet CSV']])add(label,enabled(before[key]),enabled(after[key]));
 const appearanceLabel=value=>({system:'Automatic / System',light:'Light',dark:'Dark'}[value]||'Automatic / System');
 add('Appearance',appearanceLabel(before.appearance),appearanceLabel(after.appearance));
 add('Display currency',before.display_currency,after.display_currency);
 add('Timezone',before.timezone,after.timezone);
 add('Language',before.language==='de'?'Deutsch':'English',after.language==='de'?'Deutsch':'English');
 if('username'in pending)add('Dashboard username',initial.username,pending.username.trim());
 if(pending.password)add('Dashboard password','Configured (hidden)','Will be changed (hidden)',true);
 $('reviewValues').replaceChildren();$('unchangedReviewValues').replaceChildren();$('unchangedReview').open=false;
 const changed=rows.filter(row=>row.changed).length;
 $('reviewDescription').textContent=t(!initial.complete?'New configuration — review the settings below.':changed?changed+' change'+(changed===1?'':'s')+' — compare Before and After.':'No changes. Your current settings will be retained.');
 $('unchangedReview').hidden=changed===rows.length;$('unchangedReviewTitle').textContent=t('Unchanged settings ('+(rows.length-changed)+')');
 for(const row of rows){
  const dt=document.createElement('dt'),dd=document.createElement('dd');dt.textContent=t(row.name);
  if(row.changed){
   dt.className='review-changed';dd.className='review-changed';const badge=document.createElement('span');badge.className='review-badge';badge.textContent=t(initial.complete?'Changed':'New');dt.append(badge);
   const comparison=document.createElement('div');comparison.className='review-comparison';
   function side(caption,value,className){const box=document.createElement('div'),label=document.createElement('span'),text=document.createElement('span');box.className='review-side';label.className='review-caption';label.textContent=t(caption);text.className=className;text.textContent=value;box.append(label,text);return box}
   if(initial.complete){const arrow=document.createElement('span');arrow.className='review-arrow';arrow.setAttribute('aria-hidden','true');arrow.textContent=t('→');comparison.append(side('Before',row.before,'review-old'),arrow)}
   else comparison.style.gridTemplateColumns='minmax(0,1fr)';
   comparison.append(side(initial.complete?'After':'New setting',row.after,'review-new'));dd.append(comparison);
  }else{dt.className='review-unchanged';dd.className='review-unchanged';dd.textContent=row.after}
  $(row.changed?'reviewValues':'unchangedReviewValues').append(dt,dd);
 }
}
$('settingsForm').addEventListener('submit',e=>{e.preventDefault();if(!exchangeCredentialsReady())return;const editingCredentials=showCredentials;if(editingCredentials&&$('password').value!==$('passwordConfirm').value){message('New passwords do not match.',true,'passwordConfirm');return}const draft=values();pending={settings:initial.complete?Object.fromEntries(Object.entries(draft).filter(([key,value])=>value!==originalSettings[key])):draft};if(pauseState.known&&$('pauseTransactions').checked!==pauseState.initial)pending.pause=$('pauseTransactions').checked;if(editingCredentials){const username=$('username').value.trim();if(username!==initial.username)pending.username=username;if($('password').value)pending.password=$('password').value;if($('current_password').value)pending.current_password=$('current_password').value}renderReview();$('review').showModal()});

function logSettingsCancellation(){fetch('/api/ui-events',{method:'POST',headers:{'Content-Type':'application/json','X-DCA-Action':'ui-event'},body:JSON.stringify({event:'settings_save_cancelled'}),keepalive:true}).catch(()=>{})}
function cancelSettingsReview(event){
 if($('confirm').disabled){event.preventDefault();return}
 $('review').close();pending=null;$('sensitivePassword').value='';logSettingsCancellation();
}
$('cancel').addEventListener('click',cancelSettingsReview);
$('review').addEventListener('cancel',cancelSettingsReview);
$('confirm').addEventListener('click',async()=>{
 const confirm=$('confirm'),cancel=$('cancel');
 if(!pending||confirm.disabled)return;
 if(needsPassword()&&!pending.current_password){
  if(!$('sensitivePassword').value){$('passwordConfirmationError').textContent=t('Enter your current login password to confirm these changes.');return}
  pending.current_password=$('sensitivePassword').value;
 }
 if(!$('rotationConfirmation').hidden&&$('sameExchangeAccount').checked)pending.same_exchange_account=true;
 confirm.disabled=cancel.disabled=true;
 if(initial.embedded)window.parent.postMessage({type:'dca-settings-busy',active:true},location.origin);
 try{
  await request('/api/settings',pending);
  pending=null;$('review').close();savedDraft=draftSignature();updateDirty();
  if(initial.embedded)window.parent.postMessage({type:'dca-settings-saved'},location.origin);
  else location.href='/';
 }catch(err){
  if(pending)delete pending.current_password;
  $('review').close();message(err.message,true,err.field);
  if(initial.embedded)window.parent.postMessage({type:'dca-settings-busy',active:false},location.origin);
 }finally{
  $('sensitivePassword').value='';confirm.disabled=cancel.disabled=false;
 }
});

function updatePauseDependency(){
 const live=$('live').checked;
 $('pauseTransactions').disabled=!live||!pauseState.known||pauseState.recovery;
 $('pauseCard').classList.toggle('setting-inactive',!live);
 $('pauseHint').textContent=t(live?'Exchange transactions are paused. Account checks continue.':'Enable live trading to pause transactions.');
 $('pauseStatus').textContent=t(pauseState.recovery?'Restore recovery required; restart container':!pauseState.known?'Transaction controls unavailable; trading is blocked':'');
}
function updateDependencies(){
 updatePauseDependency();
 const live=$('live').checked,automatic=$('withdrawals_enabled').checked;
 $('withdrawals_enabled').disabled=false;
 $('withdraw_threshold').disabled=!automatic;
 $('withdrawals_enabledHint').textContent=t(live?'Withdraw when the configured threshold is reached.':'Automatic withdrawals require live trading; you can configure them now.');
 $('withdraw_thresholdHint').textContent=t(!automatic?'Enable automatic withdrawals to edit this threshold.':fields.find(row=>row[0]==='withdraw_threshold')[5]);
 $('automaticWithdrawalsCard').classList.toggle('setting-inactive',false);
 $('withdraw_threshold').parentElement.classList.toggle('setting-inactive',!automatic);
}
updateDependencies();
$('live').addEventListener('change',()=>{if(!$('live').checked)$('pauseTransactions').checked=false;updateDependencies();updateDirty()});
$('withdrawals_enabled').addEventListener('change',updateDependencies);
function draftSignature(){
 const settings=[...document.querySelectorAll('[data-setting]')].map(input=>[input.id,input.type==='checkbox'?input.checked:input.value]);
 const account=showCredentials?['username','current_password','password','passwordConfirm'].map(id=>$(id).value):[];
 return JSON.stringify([settings,account,$('pauseTransactions').checked]);
}
const originalSettings=values();
let savedDraft=draftSignature(),settingsDirty=false;
function updateDirty(){
 settingsDirty=draftSignature()!==savedDraft;
 $('unsavedChanges').hidden=!settingsDirty;
}
function requestSettingsClose(){
 if($('review').open||$('backupReview').open)return;
 updateDirty();
 if(settingsDirty){$('discardDialog').showModal();return}
 if(initial.embedded)window.parent.postMessage({type:'dca-settings-close'},location.origin);else location.href='/';
}
$('settingsForm').addEventListener('input',updateDirty);$('settingsForm').addEventListener('change',updateDirty);
$('keepEditing').addEventListener('click',()=>$('discardDialog').close());
$('discardChanges').addEventListener('click',()=>{savedDraft=draftSignature();updateDirty();$('discardDialog').close();requestSettingsClose()});
$('back').addEventListener('click',event=>{event.preventDefault();requestSettingsClose()});
if(typeof window!=='undefined'&&window.addEventListener){
 window.addEventListener('message',event=>{if(initial.embedded&&event.origin===location.origin&&event.source===window.parent&&event.data?.type==='dca-settings-request-close')requestSettingsClose()});
 window.addEventListener('beforeunload',event=>{if(settingsDirty){event.preventDefault();event.returnValue=''}});
}

if(initial.embedded)window.parent.postMessage({type:'dca-settings-ready',focusWithdrawals},location.origin);

for(const id of [...fields.map(field=>field[0]),'username','current_password','password','passwordConfirm','newUsername','newPassword','confirmPassword','exchange','quote','kraken_api_key','kraken_api_secret','bitvavo_api_key','bitvavo_api_secret','kraken_withdraw_key','withdraw_address','withdraw_network','timezone','language','appearance','display_currency','dashboard_refresh_seconds']){
 const input=$(id);if(input)input.addEventListener('input',()=>clearFieldError(input));
}

// Account actions use the saved dashboard configuration, never the Settings draft.
if(initial.complete&&initial.embedded){
 $('settingsQuickActions').hidden=false;
 $('settingsWithdraw').hidden=!initial.settings.manual_withdrawal_enabled;
 $('settingsExport').hidden=!initial.settings.parqet_enabled;
 for(const [id,action] of [['settingsWithdraw','withdraw'],['settingsExport','export']])$(id).addEventListener('click',()=>{
  $('settingsWithdraw').disabled=true;$('settingsExport').disabled=true;
  window.parent.postMessage({type:'dca-settings-action',action},location.origin);
 });
 window.addEventListener('message',event=>{
  if(event.origin!==location.origin||event.source!==window.parent||event.data?.type!=='dca-dashboard-action-feedback')return;
  const {message:text,error,busy}=event.data;
  if(text!==null){$('settingsActionMessage').textContent=t(text);$('settingsActionMessage').classList.toggle('error',Boolean(error));$('settingsActionFeedback').hidden=!text}
  if(busy!==null){$('settingsWithdraw').disabled=busy;$('settingsExport').disabled=busy}
 });
 $('dismissSettingsAction').addEventListener('click',()=>{$('settingsActionFeedback').hidden=true;$('settingsActionMessage').textContent=''});
}


let restorePayload=null;
let restoreFilename='';
async function readBackupFile(file){
 if(file.size>32*1024*1024+128)throw Error('Backup file is too large.');
 const bytes=new Uint8Array(await file.arrayBuffer());let binary='';
 for(let offset=0;offset<bytes.length;offset+=8192)binary+=String.fromCharCode(...bytes.subarray(offset,offset+8192));
 return btoa(binary);
}
function backupFieldError(field,text,restore=false){
 if(restore)field=({backupLoginPassword:'restoreLoginPassword',backupPassword:'restorePassword'})[field]||field;
 if(!['backupPassword','backupLoginPassword','restorePassword','restoreLoginPassword','restoreFile'].includes(field))field='restoreFile';
 const output=$(field+'Error');output.textContent=t(text);output.hidden=!text;$(field).setAttribute('aria-invalid',text?'true':'false');
}
function clearBackupErrors(){for(const field of ['backupPassword','backupLoginPassword','restorePassword','restoreLoginPassword','restoreFile'])backupFieldError(field,'')}
for(const field of ['backupPassword','backupLoginPassword','restorePassword','restoreLoginPassword'])$(field)?.addEventListener('input',()=>backupFieldError(field,''));
function backupCredentials(restore=false){return {scope:$(restore?'restoreScope':'backupScope').value,password:$(restore?'restorePassword':'backupPassword').value,current_password:$(restore?'restoreLoginPassword':'backupLoginPassword').value}}
$('createBackup')?.addEventListener('click',async()=>{
 clearBackupErrors();const credentials=backupCredentials();
 if(!credentials.current_password){backupFieldError('backupLoginPassword','Enter your current dashboard password.');return}
 if(credentials.password.length<12){backupFieldError('backupPassword','Backup password must contain 12–1024 characters.');return}
 if(credentials.password===credentials.current_password){backupFieldError('backupPassword','Backup password must be different from the dashboard password.');return}
 const button=$('createBackup');button.disabled=true;button.setAttribute('aria-busy','true');
 try{const data=await request('/api/settings/backup',credentials);const bytes=Uint8Array.from(atob(data.archive),character=>character.charCodeAt(0)),url=URL.createObjectURL(new Blob([bytes],{type:'application/octet-stream'}));const link=document.createElement('a');link.href=url;link.download=data.filename;document.body.append(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),1000)}
 catch(error){backupFieldError(error.field||'backupPassword',error.message)}
 finally{button.disabled=false;button.setAttribute('aria-busy','false');$('backupLoginPassword').value='';$('backupPassword').value=''}
});
$('chooseRestoreFile')?.addEventListener('click',()=>$('restoreFile').click());
$('restoreFile')?.addEventListener('change',()=>{
 const file=$('restoreFile').files?.[0],name=file?.name||'';$('restoreFileName').textContent=name;$('restoreFileName').hidden=!name;
 const tooLarge=!!file&&file.size>32*1024*1024+128;
 $('restoreBackup').disabled=!file||tooLarge;backupFieldError('restoreFile',tooLarge?'Backup file is too large.':'');
});
const restoreEffects={
 full:'Restores settings, login, financial state and reporting preferences, and merges Activity. Sign in again with the login saved in the backup.',
 activity:'Adds Activity records and retains existing entries. Sign in again with your current dashboard login.',
 config:'Replaces settings, login, reporting preferences and pause status. Sign in again with the login saved in the backup.'
};
$('restoreBackup')?.addEventListener('click',async()=>{
 clearBackupErrors();const file=$('restoreFile').files[0];if(!file)return;
 const credentials=backupCredentials(true),scopeLabel=$('restoreScope').selectedOptions[0].textContent;
 if(!credentials.current_password){backupFieldError('restoreLoginPassword','Enter your current dashboard password.');$('restoreLoginPassword').focus();return}
 if(credentials.password.length<12){backupFieldError('restorePassword','Backup password must contain 12–1024 characters.');$('restorePassword').focus();return}
 if(file.size>32*1024*1024+128){backupFieldError('restoreFile','Backup file is too large.');return}
 try{restorePayload={...credentials,archive:await readBackupFile(file)};restoreFilename=file.name;$('restoreScopeName').textContent=scopeLabel;$('restoreReviewFilename').textContent=file.name;$('restoreScopeEffect').textContent=t(restoreEffects[credentials.scope]);$('backupReview').showModal()}
 catch(error){backupFieldError('restoreFile',error.message)}
});
$('cancelBackupRestore')?.addEventListener('click',()=>{restorePayload=null;restoreFilename='';$('backupReview').close()});
$('backupReview')?.addEventListener('cancel',event=>{
 if($('confirmBackupRestore').disabled){event.preventDefault();return}
 restorePayload=null;restoreFilename='';
});
$('confirmBackupRestore')?.addEventListener('click',async()=>{
 const button=$('confirmBackupRestore'),cancel=$('cancelBackupRestore'),progress=$('restoreProgress');
 if(!restorePayload||button.disabled)return;
 const filename=restoreFilename;
 button.disabled=cancel.disabled=true;
 progress.textContent=t('Restoring backup…');
 progress.focus();
 if(initial.embedded)window.parent.postMessage({type:'dca-settings-busy',active:true},location.origin);
 try{
  await request('/api/settings/restore',restorePayload);
  try{sessionStorage.setItem('bitcoinDcaRestoredBackup',filename)}catch{}
  if(initial.embedded)window.parent.postMessage({type:'dca-settings-auth-required'},location.origin);
  else location.href='/';
 }catch(error){
  button.disabled=cancel.disabled=false;
  progress.textContent='';
  $('backupReview').close();
  if(initial.embedded)window.parent.postMessage({type:'dca-settings-busy',active:false},location.origin);
  backupFieldError(error.field||'restoreFile',error.message,true);
 }finally{
  $('restoreLoginPassword').value='';$('restorePassword').value='';
  restorePayload=null;restoreFilename='';
 }
});
