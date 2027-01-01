using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using AnimeAgg.Core.Model;
using AnimeAgg.Core.Providers;
using AnimeAgg.Core.Services;
using AnimeAgg.Core.Text;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace AnimeAgg.App
{
    /// <summary>
    /// Единственное окно приложения: безрамочное (чёрный фон без системного заголовка),
    /// внутри WebView2 живёт SPA (вкладки каталога + плеер), обмен — JSON-сообщения.
    /// </summary>
    public sealed class MainForm : Form
    {
        private const string VirtualHost = "animeagg.local";

        private const int WM_NCHITTEST = 0x0084;
        private const int WM_GETMINMAXINFO = 0x0024;
        private const int WM_NCLBUTTONDOWN = 0x00A1;
        private const int HTCAPTION = 2;
        private const int HTCLIENT = 1;
        private const int HTLEFT = 10;
        private const int HTRIGHT = 11;
        private const int HTTOP = 12;
        private const int HTTOPLEFT = 13;
        private const int HTTOPRIGHT = 14;
        private const int HTBOTTOM = 15;
        private const int HTBOTTOMLEFT = 16;
        private const int HTBOTTOMRIGHT = 17;
        private const int MONITOR_DEFAULTTONEAREST = 2;

        private readonly WebView2 _webView;
        private readonly CatalogService _catalog;
        private readonly PlayerService _player;
        private readonly MediaCache _media;
        private readonly JavaScriptSerializer _json = new JavaScriptSerializer { MaxJsonLength = int.MaxValue };

        private CancellationTokenSource _playerCts;
        private CancellationTokenSource _searchCts;
        private PlayerSession _session;
        private int _sourcesSeq;
        private bool _webReady;
        private bool _updateChecking;
        private bool _updateNotified;
        private UpdateInfo _pendingUpdate;
        private bool _sectionFinished;
        private bool _firstPageRendered;
        private bool _isFullscreen;
        private Rectangle _restoreBounds;
        private FormWindowState _restoreState = FormWindowState.Normal;
        private string _pendingLinkToken;
        private HashSet<string> _openOwners = new HashSet<string>(StringComparer.Ordinal);

        /// <summary>Режим диагностики: сохранить снимок интерфейса в файл и закрыться.</summary>
        public string CapturePath { get; set; }

        /// <summary>Хэш-маршрут, который нужно открыть при старте (например, "#/watch?src=...&url=...").</summary>
        public string StartHash { get; set; }

        /// <summary>JS, который нужно выполнить перед снимком (диагностика).</summary>
        public string CaptureScript { get; set; }

        /// <summary>Дополнительная пауза после скрипта захвата (мс), для диагностики.</summary>
        public int CaptureDelayMs { get; set; }

        public MainForm()
        {
            var providers = ProviderRegistry.All;
            _catalog = new CatalogService(providers);
            _player = new PlayerService(providers);
            _media = new MediaCache();

            _catalog.Started += OnCatalogStarted;
            _catalog.PageLoaded += OnCatalogPage;
            _catalog.Status += OnCatalogStatus;
            _catalog.Failed += OnCatalogFailed;

            _media.Progress += (id, downloaded, total) =>
            {
                Send(new Dictionary<string, object>
                {
                    { "type", "media.progress" },
                    { "id", id },
                    { "downloaded", downloaded },
                    { "total", total }
                });
            };

            _media.Ready += (id, relative) =>
            {
                Send(new Dictionary<string, object>
                {
                    { "type", "media.ready" },
                    { "id", id },
                    { "url", "https://media.animeagg.local/" + relative.Replace('\\', '/') }
                });
            };

            _media.Failed += (id, message) =>
            {
                Send(new Dictionary<string, object>
                {
                    { "type", "media.error" },
                    { "id", id },
                    { "message", message }
                });
            };

            _media.Absent += (id) =>
            {
                Send(new Dictionary<string, object>
                {
                    { "type", "media.absent" },
                    { "id", id }
                });
            };

            SuspendLayout();
            AutoScaleMode = AutoScaleMode.Dpi;
            Text = "AnimeAgg Test";
            FormBorderStyle = FormBorderStyle.None;
            ClientSize = new Size(1400, 900);
            MinimumSize = new Size(500, 600);
            StartPosition = FormStartPosition.CenterScreen;
            BackColor = Color.FromArgb(7, 9, 13);
            DoubleBuffered = true;
            KeyPreview = true;

            try
            {
                Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            }
            catch
            {
                // иконка не критична
            }

            _webView = new WebView2
            {
                Dock = DockStyle.Fill,
                DefaultBackgroundColor = Color.FromArgb(7, 9, 13)
            };

            Controls.Add(_webView);
            ResumeLayout(false);

            UpdateFramePadding();

            Load += OnFormLoad;
            Resize += (s, e) =>
            {
                UpdateFramePadding();
                SendWindowState();
            };
            Deactivate += (s, e) =>
            {
                // Alt+Tab в полноэкранном режиме: выходим из него, чтобы
                // окно не удерживало фокус и не перекрывало другие приложения.
                if (_isFullscreen)
                {
                    SetFullscreen(false);
                }
            };
            FormClosed += (s, e) =>
            {
                _catalog.Cancel();
                _media.CancelAll(true);
                _media.KeepOnly(_openOwners, true);
                if (_playerCts != null)
                {
                    _playerCts.Cancel();
                }
            };
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            TryEnableRoundedCorners();
        }

        private void TryEnableRoundedCorners()
        {
            SetWindowChrome(false);
        }

        /// <summary>
        /// Оставляет скругление окна, но убирает 1px серую рамку DWM —
        /// и в обычном, и в полноэкранном режиме.
        /// </summary>
        private void SetWindowChrome(bool fullscreen)
        {
            try
            {
                // DWMWA_WINDOW_CORNER_PREFERENCE = 33
                // DWMWCP_ROUND = 2, DWMWCP_DONOTROUND = 1
                var corners = fullscreen ? 1 : 2;
                DwmSetWindowAttribute(Handle, 33, ref corners, sizeof(int));

                // DWMWA_BORDER_COLOR = 34
                // DWMWA_COLOR_NONE = 0xFFFFFFFE
                var border = unchecked((int)0xFFFFFFFE);
                DwmSetWindowAttribute(Handle, 34, ref border, sizeof(int));
            }
            catch
            {
                // на Windows 10 атрибуты отсутствуют — это нормально
            }
        }

        private async void OnFormLoad(object sender, EventArgs e)
        {
            ResetPartyLog();

            if (string.IsNullOrWhiteSpace(CapturePath))
            {
                ProtocolRegistration.Register(ShareLink.Scheme);
                SingleInstance.StartServer(OnInstanceMessage);
            }

            try
            {
                var userData = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "AnimeAgg",
                    "WebView2");
                Directory.CreateDirectory(userData);

                var environment = await CoreWebView2Environment.CreateAsync(null, userData, null)
                    .ConfigureAwait(true);
                await _webView.EnsureCoreWebView2Async(environment).ConfigureAwait(true);

                var core = _webView.CoreWebView2;
                core.Settings.IsStatusBarEnabled = false;
                core.Settings.AreDevToolsEnabled = true;
                core.Settings.IsZoomControlEnabled = false;
                core.Settings.IsSwipeNavigationEnabled = false;
                core.Settings.AreDefaultContextMenusEnabled = true;

                var webDir = ResolveWebDir();
                core.SetVirtualHostNameToFolderMapping(
                    VirtualHost,
                    webDir,
                    CoreWebView2HostResourceAccessKind.DenyCors);

                core.SetVirtualHostNameToFolderMapping(
                    "media.animeagg.local",
                    _media.Directory,
                    CoreWebView2HostResourceAccessKind.Allow);

                core.WebMessageReceived += OnWebMessage;
                core.NewWindowRequested += OnNewWindowRequested;
                core.NavigationStarting += OnNavigationStarting;

                // CDN DreamersCast не отдаёт CORS — проксируем HLS через приложение.
                core.AddWebResourceRequestedFilter(
                    "https://play.dreamerscast.com/*",
                    CoreWebView2WebResourceContext.All);

                core.WebResourceRequested += OnWebResourceRequested;

                core.Navigate("https://" + VirtualHost + "/index.html" + (StartHash ?? string.Empty));

                if (!string.IsNullOrWhiteSpace(CapturePath))
                {
                    await CaptureAsync(CapturePath).ConfigureAwait(true);
                }
            }
            catch (Exception ex)
            {
                MessageBox.Show(
                    this,
                    "Не удалось запустить WebView2 (Microsoft Edge WebView2 Runtime).\r\n\r\n" +
                    "Установите компонент «WebView2 Runtime» с сайта Microsoft и запустите приложение снова.\r\n\r\n" +
                    ex.Message,
                    "AnimeAgg",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error);
                Close();
            }
        }

        private static string ResolveWebDir()
        {
            var baseDir = AppDomain.CurrentDomain.BaseDirectory;
            var candidates = new[]
            {
                Path.Combine(baseDir, "web"),
                Path.GetFullPath(Path.Combine(baseDir, "..", "web"))
            };

            foreach (var candidate in candidates)
            {
                if (File.Exists(Path.Combine(candidate, "index.html")))
                {
                    return candidate;
                }
            }

            return candidates[0];
        }

        /* ----------------------------- Оконные сообщения ----------------------------- */

        protected override void WndProc(ref Message m)
        {
            if (m.Msg == WM_NCHITTEST)
            {
                if (WindowState != FormWindowState.Normal)
                {
                    m.Result = (IntPtr)HTCLIENT;
                    return;
                }

                base.WndProc(ref m);
                if ((int)m.Result != HTCLIENT)
                {
                    return;
                }

                var lParam = m.LParam.ToInt64();
                var screenPoint = new Point((short)(lParam & 0xFFFF), (short)((lParam >> 16) & 0xFFFF));
                var client = PointToClient(screenPoint);
                var border = (int)Math.Ceiling(6 * (DeviceDpi / 96.0));

                var left = client.X <= border;
                var right = client.X >= ClientSize.Width - border;
                var top = client.Y <= border;
                var bottom = client.Y >= ClientSize.Height - border;

                if (top && left)
                {
                    m.Result = (IntPtr)HTTOPLEFT;
                }
                else if (top && right)
                {
                    m.Result = (IntPtr)HTTOPRIGHT;
                }
                else if (bottom && left)
                {
                    m.Result = (IntPtr)HTBOTTOMLEFT;
                }
                else if (bottom && right)
                {
                    m.Result = (IntPtr)HTBOTTOMRIGHT;
                }
                else if (left)
                {
                    m.Result = (IntPtr)HTLEFT;
                }
                else if (right)
                {
                    m.Result = (IntPtr)HTRIGHT;
                }
                else if (top)
                {
                    m.Result = (IntPtr)HTTOP;
                }
                else if (bottom)
                {
                    m.Result = (IntPtr)HTBOTTOM;
                }

                return;
            }

            if (m.Msg == WM_GETMINMAXINFO)
            {
                var info = (MINMAXINFO)Marshal.PtrToStructure(m.LParam, typeof(MINMAXINFO));
                var monitor = MonitorFromWindow(Handle, MONITOR_DEFAULTTONEAREST);
                if (monitor != IntPtr.Zero)
                {
                    var monitorInfo = new MONITORINFO { cbSize = Marshal.SizeOf(typeof(MONITORINFO)) };
                    if (GetMonitorInfo(monitor, ref monitorInfo))
                    {
                        info.ptMaxPosition.X = monitorInfo.rcWork.Left - monitorInfo.rcMonitor.Left;
                        info.ptMaxPosition.Y = monitorInfo.rcWork.Top - monitorInfo.rcMonitor.Top;
                        info.ptMaxSize.X = monitorInfo.rcWork.Right - monitorInfo.rcWork.Left;
                        info.ptMaxSize.Y = monitorInfo.rcWork.Bottom - monitorInfo.rcWork.Top;
                    }
                }

                var scale = DeviceDpi / 96.0;
                info.ptMinTrackSize.X = (int)(500 * scale);
                info.ptMinTrackSize.Y = (int)(600 * scale);
                Marshal.StructureToPtr(info, m.LParam, false);
                return;
            }

            base.WndProc(ref m);
        }

        private void StartWindowDrag()
        {
            ReleaseCapture();
            SendMessage(Handle, WM_NCLBUTTONDOWN, (IntPtr)HTCAPTION, IntPtr.Zero);
        }

        private void ToggleMaximize()
        {
            WindowState = WindowState == FormWindowState.Maximized
                ? FormWindowState.Normal
                : FormWindowState.Maximized;
            UpdateFramePadding();
            SendWindowState();
        }

        /// <summary>
        /// Безрамочное окно: WebView2 не должен закрывать край формы, иначе
        /// не работает изменение размера за границы.
        /// </summary>
        private void UpdateFramePadding()
        {
            if (_isFullscreen)
            {
                Padding = new Padding(0);
                return;
            }

            Padding = WindowState == FormWindowState.Maximized
                ? new Padding(0)
                : new Padding((int)Math.Round(6 * (DeviceDpi / 96.0)));
        }

        /// <summary>Полноэкранный режим плеера: окно на весь монитор поверх панели задач.</summary>
        private void SetFullscreen(bool on)
        {
            if (on == _isFullscreen)
            {
                return;
            }

            if (on)
            {
                _restoreBounds = Bounds;
                _restoreState = WindowState;
                _isFullscreen = true;

                WindowState = FormWindowState.Normal;
                var screen = Screen.FromControl(this);
                Bounds = screen.Bounds;
                TopMost = true;
                SetWindowChrome(true);
            }
            else
            {
                _isFullscreen = false;
                TopMost = false;
                SetWindowChrome(false);

                if (_restoreBounds.Width > 0 && _restoreBounds.Height > 0)
                {
                    Bounds = _restoreBounds;
                }

                if (_restoreState != FormWindowState.Normal)
                {
                    WindowState = _restoreState;
                }
            }

            UpdateFramePadding();
            SendWindowState();
        }

        private void SendWindowState()
        {
            Send(new Dictionary<string, object>
            {
                { "type", "window.state" },
                { "maximized", WindowState == FormWindowState.Maximized },
                { "fullscreen", _isFullscreen }
            });
        }

        /* ----------------------------- Мост SPA ------------------------------------ */

        private void OnNewWindowRequested(object sender, CoreWebView2NewWindowRequestedEventArgs e)
        {
            // Попапы сторонних плееров не должны открывать браузер.
            e.Handled = true;
        }

        private void OnNavigationStarting(object sender, CoreWebView2NavigationStartingEventArgs e)
        {
            if (IsTrustedAppUri(e.Uri))
            {
                return;
            }

            e.Cancel = true;
        }

        private static bool IsTrustedAppUri(string value)
        {
            if (string.IsNullOrWhiteSpace(value))
            {
                return false;
            }

            if (string.Equals(value, "about:blank", StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }

            if (!Uri.TryCreate(value, UriKind.Absolute, out var uri))
            {
                return false;
            }

            return string.Equals(uri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase) &&
                   string.Equals(uri.Host, VirtualHost, StringComparison.OrdinalIgnoreCase);
        }

        /// <summary>
        /// Прокси для HLS-сегментов DreamersCast: забираем поток приложением
        /// и отдаём в WebView2 с CORS-заголовками.
        /// </summary>
        private async void OnWebResourceRequested(object sender, CoreWebView2WebResourceRequestedEventArgs e)
        {
            var deferral = e.GetDeferral();
            try
            {
                var request = e.Request;

                using (var httpRequest = new System.Net.Http.HttpRequestMessage(
                    new System.Net.Http.HttpMethod(request.Method), request.Uri))
                {
                    if (request.Headers.Contains("Range"))
                    {
                        httpRequest.Headers.TryAddWithoutValidation("Range", request.Headers.GetHeader("Range"));
                    }

                    httpRequest.Headers.TryAddWithoutValidation("Referer", "https://dreamerscast.com/");
                    httpRequest.Headers.TryAddWithoutValidation("User-Agent", Core.Net.Http.UserAgent);

                    using (var response = await Core.Net.Http
                        .SendAsync(httpRequest, CancellationToken.None))
                    {
                        var bytes = await response.Content.ReadAsByteArrayAsync();

                        var headers = new System.Text.StringBuilder();
                        headers.Append("Access-Control-Allow-Origin: *\r\n");
                        headers.Append("Access-Control-Allow-Methods: GET, HEAD, OPTIONS\r\n");
                        headers.Append("Access-Control-Allow-Headers: *\r\n");
                        headers.Append("Access-Control-Expose-Headers: Content-Length, Content-Range, Content-Type\r\n");

                        if (response.Content.Headers.ContentType != null)
                        {
                            headers.Append("Content-Type: ").Append(response.Content.Headers.ContentType).Append("\r\n");
                        }

                        if (response.Content.Headers.ContentRange != null)
                        {
                            headers.Append("Content-Range: ").Append(response.Content.Headers.ContentRange).Append("\r\n");
                        }

                        headers.Append("Content-Length: ").Append(bytes.Length).Append("\r\n");
                        headers.Append("Cache-Control: no-store\r\n");

                        e.Response = _webView.CoreWebView2.Environment.CreateWebResourceResponse(
                            new MemoryStream(bytes),
                            (int)response.StatusCode,
                            string.IsNullOrEmpty(response.ReasonPhrase) ? "OK" : response.ReasonPhrase,
                            headers.ToString());

                    }
                }
            }
            catch (Exception ex)
            {
                ProxyLog("ERR " + ex);
                Debug.WriteLine("[proxy] " + ex.Message);
            }
            finally
            {
                deferral.Complete();
            }
        }

        private static void ProxyLog(string message)
        {
            try
            {
                File.AppendAllText(
                    Path.Combine(Path.GetTempPath(), "animeagg-proxy.log"),
                    DateTime.Now.ToString("HH:mm:ss.fff") + " " + message + Environment.NewLine);
            }
            catch
            {
                // лог не критичен
            }
        }

        private async void OnWebMessage(object sender, CoreWebView2WebMessageReceivedEventArgs e)
        {
            if (!IsTrustedAppUri(e.Source))
            {
                Debug.WriteLine("[bridge] rejected source: " + e.Source);
                return;
            }

            Dictionary<string, object> message;
            try
            {
                message = _json.Deserialize<Dictionary<string, object>>(e.WebMessageAsJson);
            }
            catch (Exception ex)
            {
                Debug.WriteLine("[bridge] bad message: " + ex.Message);
                return;
            }

            if (message == null)
            {
                return;
            }

            var type = JsonUtil.GetString(message, "type");
            try
            {
                switch (type)
                {
                    case "ready":
                        _webReady = true;
                        SendConfig();
                        SendWindowState();
                        if (!string.IsNullOrEmpty(_pendingLinkToken))
                        {
                            var pending = _pendingLinkToken;
                            _pendingLinkToken = null;
                            SendAppLink(pending);
                        }

                        NotifyUpdateErrorIfAny();
                        _ = SendChangelogAsync();
                        _ = CheckUpdatesAsync(false);
                        _catalog.LoadSection(_catalog.DefaultSectionId, false);
                        break;

                    case "catalog.load":
                        _sectionFinished = false;
                        _catalog.LoadSection(JsonUtil.GetString(message, "sectionId"), JsonUtil.GetBool(message, "force"));
                        break;

                    case "catalog.more":
                        _catalog.LoadMore(JsonUtil.GetInt(message, "count"));
                        break;

                    case "catalog.search":
                        await SearchCatalogAsync(message).ConfigureAwait(true);
                        break;

                    case "catalog.search.extra":
                        await SearchCatalogExtraAsync(message).ConfigureAwait(true);
                        break;

                    case "catalog.find":
                        await FindCatalogAsync(message).ConfigureAwait(true);
                        break;

                    case "player.open":
                        await OpenPlayerAsync(message).ConfigureAwait(true);
                        break;

                    case "player.sources":
                        await LoadSourcesAsync(message).ConfigureAwait(true);
                        break;

                    case "player.close":
                        _session = null;
                        if (_playerCts != null)
                        {
                            _playerCts.Cancel();
                        }

                        break;

                    case "window.minimize":
                        WindowState = FormWindowState.Minimized;
                        break;

                    case "window.toggleMaximize":
                        ToggleMaximize();
                        break;

                    case "window.close":
                        Close();
                        break;

                    case "window.drag":
                        StartWindowDrag();
                        break;

                    case "window.fullscreen":
                        SetFullscreen(JsonUtil.GetBool(message, "on"));
                        break;

                    case "media.prefetch":
                        _media.Start(
                            JsonUtil.GetString(message, "id"),
                            JsonUtil.GetString(message, "url"),
                            JsonUtil.GetInt(message, "level"),
                            JsonUtil.GetString(message, "owner"));
                        break;

                    case "media.lookup":
                    {
                        var request = JsonUtil.GetInt(message, "request");
                        var owner = JsonUtil.GetString(message, "owner");
                        var ready = new List<Dictionary<string, object>>();

                        foreach (var item in JsonUtil.GetList(message, "items"))
                        {
                            var id = JsonUtil.GetString(item, "id");
                            var level = JsonUtil.GetInt(item, "level");
                            if (_media.TryGet(id, level, out var relative))
                            {
                                _media.AssignOwner(id, owner);
                                ready.Add(new Dictionary<string, object>
                                {
                                    { "id", id },
                                    { "url", "https://media.animeagg.local/" + relative.Replace('\\', '/') }
                                });
                            }
                        }

                        Send(new Dictionary<string, object>
                        {
                            { "type", "media.lookup.result" },
                            { "request", request },
                            { "items", ready }
                        });
                        break;
                    }

                    case "media.clearTitle":
                        _media.ClearTitle(JsonUtil.GetString(message, "owner"));
                        break;

                    case "media.clear":
                        _media.ClearAll();
                        break;

                    case "media.drop":
                        _media.Drop(JsonUtil.GetString(message, "id"));
                        break;

                    case "update.check":
                        _ = CheckUpdatesAsync(true);
                        break;

                    case "update.apply":
                        await ApplyUpdateAsync().ConfigureAwait(true);
                        break;

                    case "app.openExternal":
                        OpenExternal(JsonUtil.GetString(message, "url"));
                        break;

                    case "app.openTitles":
                    {
                        var owners = new HashSet<string>(StringComparer.Ordinal);
                        foreach (var item in JsonUtil.GetList(message, "owners"))
                        {
                            var owner = JsonUtil.GetString(item, "owner").Trim();
                            if (owner.Length > 0)
                            {
                                owners.Add(owner);
                            }
                        }

                        _openOwners = owners;
                        break;
                    }

                    case "app.copy":
                    {
                        var text = JsonUtil.GetString(message, "text");
                        if (string.IsNullOrEmpty(text))
                        {
                            break;
                        }

                        try
                        {
                            Clipboard.SetText(text);
                            SendToast("ok", "Ссылка скопирована");
                        }
                        catch (Exception ex)
                        {
                            SendToast("error", "Не удалось скопировать: " + ex.Message);
                        }

                        break;
                    }

                    case "app.log":
                        Debug.WriteLine("[js] " + JsonUtil.GetString(message, "message"));
                        break;

                    case "app.partyLog":
                        AppendPartyLog(JsonUtil.GetString(message, "message"));
                        break;
                }
            }
            catch (Exception ex)
            {
                Debug.WriteLine("[bridge] " + type + ": " + ex);
                SendToast("error", ex.Message);
            }
        }

        private void SendConfig()
        {
            var sources = ProviderRegistry.All
                .Select(p => new Dictionary<string, object>
                {
                    { "id", p.Id },
                    { "name", p.Name }
                })
                .ToList();

            var sections = _catalog.Sections
                .Select(s => new Dictionary<string, object>
                {
                    { "id", s.Id },
                    { "name", s.Name }
                })
                .ToList();

            Send(new Dictionary<string, object>
            {
                { "type", "config" },
                { "sources", sources },
                { "sections", sections },
                { "defaultSectionId", _catalog.DefaultSectionId },
                { "version", AppInfo.Version }
            });
        }

        private async Task SendChangelogAsync()
        {
            try
            {
                var body = await ReleaseUpdater
                    .GetNotesAsync(AppInfo.Version, CancellationToken.None)
                    .ConfigureAwait(true);

                if (string.IsNullOrWhiteSpace(body))
                {
                    return;
                }

                Send(new Dictionary<string, object>
                {
                    { "type", "changelog" },
                    { "version", AppInfo.Version },
                    { "body", body }
                });
            }
            catch (Exception ex)
            {
                Debug.WriteLine("[changelog] " + ex.Message);
            }
        }

        private async Task CheckUpdatesAsync(bool manual)
        {
            if (_updateChecking)
            {
                return;
            }

            _updateChecking = true;
            try
            {
                if (manual)
                {
                    SendToast("info", "Проверяем обновления…");
                }

                var info = await Task
                    .Run(() => UpdateService.CheckAsync(AppInfo.Version, CancellationToken.None))
                    .ConfigureAwait(true);

                _pendingUpdate = info;

                Send(new Dictionary<string, object>
                {
                    { "type", "update.info" },
                    { "current", info.Current ?? AppInfo.Version },
                    { "available", info.Available ?? string.Empty },
                    { "canUpdate", info.CanUpdate },
                    { "reason", info.Reason ?? string.Empty },
                    { "kind", info.Kind ?? string.Empty }
                });

                if (info.CanUpdate && !_updateNotified)
                {
                    _updateNotified = true;
                    SendToast("info", "Доступна новая версия " + info.Available + ".");
                }
                else if (manual && !info.CanUpdate)
                {
                    SendToast("info", info.Reason ?? "Установлена последняя версия.");
                }
            }
            catch (Exception ex)
            {
                Debug.WriteLine("[update] " + ex);
                if (manual)
                {
                    SendToast("error", "Не удалось проверить обновления: " + ex.Message);
                }
            }
            finally
            {
                _updateChecking = false;
            }
        }

        private void NotifyUpdateErrorIfAny()
        {
            var error = GitUpdater.TakeError();
            if (!string.IsNullOrEmpty(error))
            {
                SendToast("error", "Не удалось обновить: " + error);
            }
        }

        private async Task ApplyUpdateAsync()
        {
            var update = _pendingUpdate;
            if (update == null || !update.CanUpdate)
            {
                SendToast("info", "Обновление не найдено. Проверьте ещё раз.");
                return;
            }

            if (string.Equals(update.Kind, "git", StringComparison.OrdinalIgnoreCase))
            {
                if (GitUpdater.StartUpdate(out var gitError))
                {
                    Close();
                }
                else
                {
                    SendToast("error", gitError);
                }

                return;
            }

            SendToast("info", "Скачиваем обновление…");
            try
            {
                var zip = await ReleaseUpdater
                    .DownloadAsync(update, CancellationToken.None)
                    .ConfigureAwait(true);

                if (string.IsNullOrWhiteSpace(zip))
                {
                    SendToast("error", "Не удалось скачать обновление.");
                    return;
                }

                if (ReleaseUpdater.StartInstall(zip, out var installError))
                {
                    Close();
                }
                else
                {
                    SendToast("error", installError);
                }
            }
            catch (Exception ex)
            {
                Debug.WriteLine("[update] download: " + ex);
                SendToast("error", "Не удалось скачать обновление: " + ex.Message);
            }
        }

        private async Task OpenPlayerAsync(Dictionary<string, object> message)
        {
            var sourceId = JsonUtil.GetString(message, "sourceId");
            var detailUrl = JsonUtil.GetString(message, "detailUrl");
            var coverUrl = JsonUtil.GetString(message, "coverUrl");
            var titleSeason = JsonUtil.GetInt(message, "titleSeason");
            var title = JsonUtil.GetString(message, "title").Trim();

            // Пользователь источник не выбирает: открываем тайтл сразу на всех
            // найденных сайтах и склеиваем их озвучки/серии.
            var refs = new List<SourceRef>();
            if (!string.IsNullOrWhiteSpace(detailUrl))
            {
                refs.Add(new SourceRef { SourceId = sourceId, DetailUrl = detailUrl });
            }

            foreach (var item in JsonUtil.GetList(message, "sources"))
            {
                var id = JsonUtil.GetString(item, "sourceId");
                var url = JsonUtil.GetString(item, "url");
                if (string.IsNullOrWhiteSpace(id) || string.IsNullOrWhiteSpace(url))
                {
                    continue;
                }

                if (refs.Any(r =>
                    string.Equals(r.SourceId, id, StringComparison.OrdinalIgnoreCase) &&
                    string.Equals(r.DetailUrl, url, StringComparison.OrdinalIgnoreCase)))
                {
                    continue;
                }

                refs.Add(new SourceRef { SourceId = id, DetailUrl = url });
            }

            if (refs.Count == 0)
            {
                Send(new Dictionary<string, object>
                {
                    { "type", "player.error" },
                    { "message", "Не указана ссылка на тайтл." }
                });
                return;
            }

            if (_playerCts != null)
            {
                _playerCts.Cancel();
                _playerCts.Dispose();
            }

            _playerCts = new CancellationTokenSource();
            var token = _playerCts.Token;
            _session = null;
            _sourcesSeq += 1;

            try
            {
                AppendPartyLog("[player] open title='" + title + "' refs=" + refs.Count +
                               " (" + string.Join(",", refs.Select(r => r.SourceId)) + ")");

                if (refs.Count <= 2 && !string.IsNullOrWhiteSpace(title))
                {
                    await AddSourcesByTitleAsync(title, refs, token).ConfigureAwait(true);
                    AppendPartyLog("[player] enriched refs=" + refs.Count +
                                   " (" + string.Join(",", refs.Select(r => r.SourceId)) + ")");
                }

                var session = await _player.OpenAsync(refs, titleSeason, token).ConfigureAwait(true);
                if (token.IsCancellationRequested)
                {
                    return;
                }

                _session = session;
                var firstEpisode = session.Episodes.FirstOrDefault();
                if (firstEpisode != null)
                {
                    AppendPartyLog("[player] voices S" + firstEpisode.Season + "E" + firstEpisode.Episode +
                                   " = " + string.Join(" | ", firstEpisode.Voices.Select(v => v.Label)));
                }

                Send(BuildPlayerInfo(session, coverUrl));
            }
            catch (OperationCanceledException)
            {
                // пользователь ушёл с формы раньше, чем пришёл ответ
            }
            catch (Exception ex)
            {
                Send(new Dictionary<string, object>
                {
                    { "type", "player.error" },
                    { "message", ex.Message }
                });
            }
        }

        /// <summary>
        /// Добирает источники по названию, если карточка пришла из одного раздела:
        /// сайты раскладывают один тайтл по разным разделам (сериалы/онгоинги),
        /// из-за чего без этого в плеере была бы только одна озвучка.
        /// </summary>
        private static async Task AddSourcesByTitleAsync(
            string title,
            List<SourceRef> refs,
            CancellationToken token)
        {
            var known = new HashSet<string>(refs.Select(r => r.SourceId), StringComparer.OrdinalIgnoreCase);
            var targets = ProviderRegistry.All
                .Where(provider => !known.Contains(provider.Id))
                .ToList();

            if (targets.Count == 0)
            {
                return;
            }

            var tasks = targets.Select(async provider =>
            {
                try
                {
                    using (var cts = CancellationTokenSource.CreateLinkedTokenSource(token))
                    {
                        cts.CancelAfter(TimeSpan.FromSeconds(7));
                        var items = await provider.SearchAsync(title, cts.Token).ConfigureAwait(false);
                        return Tuple.Create(provider, items);
                    }
                }
                catch
                {
                    return Tuple.Create<IAnimeProvider, IReadOnlyList<CatalogEntry>>(provider, null);
                }
            }).ToList();

            var results = await Task.WhenAll(tasks).ConfigureAwait(false);
            foreach (var result in results)
            {
                var items = result.Item2;
                if (items == null)
                {
                    continue;
                }

                var best = items
                    .Where(item => item != null && !string.IsNullOrWhiteSpace(item.Url))
                    .Where(item => TextUtil.IsSameTitle(title, item.Title))
                    .OrderByDescending(item => TextUtil.Similarity(
                        TextUtil.NormalizeTitle(title),
                        TextUtil.NormalizeTitle(item.Title)))
                    .FirstOrDefault();

                if (best == null)
                {
                    continue;
                }

                if (refs.Any(r => string.Equals(r.DetailUrl, best.Url, StringComparison.OrdinalIgnoreCase)))
                {
                    continue;
                }

                refs.Add(new SourceRef
                {
                    SourceId = result.Item1.Id,
                    DetailUrl = best.Url
                });
            }
        }

        private static Dictionary<string, object> BuildPlayerInfo(PlayerSession session, string coverUrl)
        {
            var title = session.Playlist != null && !string.IsNullOrWhiteSpace(session.Playlist.TitleName)
                ? session.Playlist.TitleName
                : (session.Info != null ? session.Info.Title : string.Empty);

            var episodes = session.Episodes
                .Select(episode => new Dictionary<string, object>
                {
                    { "season", episode.Season },
                    { "episode", episode.Episode },
                    { "label", episode.Label },
                    {
                        "voices", episode.Voices.Select(voice => new Dictionary<string, object>
                        {
                            { "vkId", voice.VkId },
                            { "key", voice.Key },
                            { "label", voice.Label },
                            { "studio", voice.Studio },
                            { "type", voice.Type }
                        }).ToList()
                    }
                })
                .ToList();

            var seasons = session.Seasons
                .Select(season => new Dictionary<string, object>
                {
                    { "season", season.Season },
                    { "label", season.Label },
                    { "episodeCount", season.EpisodeCount }
                })
                .ToList();

            var info = session.Info;
            var hasEpisodes = session.HasEpisodes;

            return new Dictionary<string, object>
            {
                { "type", "player.info" },
                { "sourceId", session.Provider != null ? session.Provider.Id : string.Empty },
                { "sourceName", string.Empty },
                { "siteUrl", info != null ? info.SiteUrl ?? string.Empty : string.Empty },
                { "title", title },
                { "coverUrl", coverUrl },
                { "description", session.Description ?? string.Empty },
                { "embedUrl", hasEpisodes || info == null ? string.Empty : info.EmbedUrl ?? string.Empty },
                { "announcement", !hasEpisodes && info != null && info.Announcement },
                { "notice", hasEpisodes || info == null ? string.Empty : info.Notice ?? string.Empty },
                { "blocked", !hasEpisodes && info != null && info.Blocked },
                { "blockedReason", hasEpisodes || info == null ? string.Empty : info.BlockedReason ?? string.Empty },
                { "hasEpisodes", hasEpisodes },
                { "isSerial", session.Playlist == null || session.Playlist.IsSerial },
                { "defaultVkId", session.DefaultVkId ?? string.Empty },
                { "seasons", seasons },
                { "episodes", episodes }
            };
        }

        private async Task LoadSourcesAsync(Dictionary<string, object> message)
        {
            var vkId = JsonUtil.GetString(message, "voiceKey");
            if (string.IsNullOrWhiteSpace(vkId))
            {
                vkId = JsonUtil.GetString(message, "vkId");
            }

            var season = JsonUtil.GetInt(message, "season");
            var episode = JsonUtil.GetInt(message, "episode");
            var session = _session;
            if (session == null || string.IsNullOrWhiteSpace(vkId))
            {
                return;
            }

            var seq = ++_sourcesSeq;

            try
            {
                var resolved = await _player
                    .GetBestSourcesAsync(session, vkId, season, episode, CancellationToken.None)
                    .ConfigureAwait(true);

                if (seq != _sourcesSeq || !ReferenceEquals(session, _session))
                {
                    // Пока выбирали лучший поток, пользователь сменил озвучку/серию.
                    return;
                }

                var sources = resolved.Sources;
                Send(new Dictionary<string, object>
                {
                    { "type", "player.sources" },
                    { "vkId", vkId },
                    { "sourceId", resolved.SourceId ?? string.Empty },
                    { "sourceName", resolved.SourceName ?? string.Empty },
                    { "detailUrl", resolved.DetailUrl ?? string.Empty },
                    { "thumbUrl", sources.ThumbUrl },
                    { "duration", sources.Duration },
                    { "embedUrl", sources.EmbedUrl ?? string.Empty },
                    {
                        "qualities", sources.Qualities.Select(q => new Dictionary<string, object>
                        {
                            { "label", q.Label },
                            { "height", q.Height },
                            { "url", q.Url },
                            { "level", q.Level }
                        }).ToList()
                    }
                });
            }
            catch (Exception ex)
            {
                if (seq != _sourcesSeq || !ReferenceEquals(session, _session))
                {
                    return;
                }

                Send(new Dictionary<string, object>
                {
                    { "type", "player.error" },
                    { "message", ex.Message }
                });
            }
        }

        private async Task FindCatalogAsync(Dictionary<string, object> message)
        {
            var request = JsonUtil.GetInt(message, "request");
            var query = JsonUtil.GetString(message, "query").Trim();
            var items = new List<Dictionary<string, object>>();

            try
            {
                if (query.Length >= 2)
                {
                    var found = await _catalog.SearchAsync(query, CancellationToken.None).ConfigureAwait(true);
                    items = found.Select(ToItemDto).ToList();
                }
            }
            catch (Exception ex)
            {
                Debug.WriteLine("[find] " + ex.Message);
            }

            Send(new Dictionary<string, object>
            {
                { "type", "catalog.find.result" },
                { "request", request },
                { "query", query },
                { "items", items }
            });
        }

        private async Task SearchCatalogExtraAsync(Dictionary<string, object> message)
        {
            var query = JsonUtil.GetString(message, "query").Trim();
            if (query.Length < 2)
            {
                return;
            }

            try
            {
                var items = await _catalog.SearchAsync(query, CancellationToken.None).ConfigureAwait(true);
                Send(new Dictionary<string, object>
                {
                    { "type", "catalog.search.results" },
                    { "query", query },
                    { "extra", true },
                    { "items", items.Select(ToItemDto).ToList() }
                });
            }
            catch (Exception ex)
            {
                Send(new Dictionary<string, object>
                {
                    { "type", "catalog.search.error" },
                    { "query", query },
                    { "extra", true },
                    { "message", ex.Message }
                });
            }
        }

        private async Task SearchCatalogAsync(Dictionary<string, object> message)
        {
            var query = JsonUtil.GetString(message, "query").Trim();
            if (query.Length < 2)
            {
                return;
            }

            if (_searchCts != null)
            {
                _searchCts.Cancel();
                _searchCts.Dispose();
            }

            _searchCts = new CancellationTokenSource();
            var token = _searchCts.Token;

            try
            {
                var items = await _catalog.SearchAsync(query, token).ConfigureAwait(true);
                if (token.IsCancellationRequested)
                {
                    return;
                }

                Send(new Dictionary<string, object>
                {
                    { "type", "catalog.search.results" },
                    { "query", query },
                    { "items", items.Select(ToItemDto).ToList() }
                });
            }
            catch (OperationCanceledException)
            {
                // запрос устарел — пользователь продолжил печатать
            }
            catch (Exception ex)
            {
                Send(new Dictionary<string, object>
                {
                    { "type", "catalog.search.error" },
                    { "query", query },
                    { "message", ex.Message }
                });
            }
        }

        private void OnCatalogStarted(CatalogStartInfo info)        {
            Send(new Dictionary<string, object>
            {
                { "type", "catalog.start" },
                { "sectionId", info.SectionId },
                { "fromCache", info.FromCache },
                { "totalPages", info.TotalPages },
                { "cachedAt", info.CachedAt.HasValue ? info.CachedAt.Value.ToString("o") : null }
            });
        }

        private void OnCatalogPage(CatalogPageInfo info)
        {
            _sectionFinished = !info.HasMore;
            _firstPageRendered = true;
            var items = info.Items.Select(ToItemDto).ToList();

            Send(new Dictionary<string, object>
            {
                { "type", "catalog.page" },
                { "sectionId", info.SectionId },
                { "page", info.Page },
                { "totalPages", info.TotalPages },
                { "hasMore", info.HasMore },
                { "items", items }
            });
        }

        private void OnCatalogFailed(string message)
        {
            Send(new Dictionary<string, object>
            {
                { "type", "catalog.error" },
                { "message", message }
            });
        }

        private void OnCatalogStatus(CatalogStatusInfo info)
        {
            Send(new Dictionary<string, object>
            {
                { "type", "catalog.status" },
                { "sectionId", info.SectionId },
                { "message", info.Message },
                { "busy", info.Busy }
            });
        }

        private static Dictionary<string, object> ToItemDto(AggregatedTitle item)
        {
            var sources = item.Sources
                .Select(source => new Dictionary<string, object>
                {
                    { "sourceId", source.SourceId },
                    { "sourceName", source.SourceName },
                    { "url", source.Url },
                    { "position", source.Position },
                    { "episode", source.EpisodeLabel },
                    { "status", source.Status },
                    { "year", source.Year },
                    { "season", source.SeasonLabel },
                    { "coverUrl", source.CoverUrl }
                })
                .ToList();

            return new Dictionary<string, object>
            {
                { "id", item.Id },
                { "title", item.Title },
                { "coverUrl", item.CoverUrl },
                { "status", item.Status },
                { "episode", item.EpisodeLabel },
                { "year", item.Year },
                { "season", item.SeasonLabel },
                { "sources", sources }
            };
        }

        private void SendToast(string kind, string message)
        {
            Send(new Dictionary<string, object>
            {
                { "type", "toast" },
                { "kind", kind },
                { "message", message }
            });
        }

        private void OnInstanceMessage(string message)
        {
            if (string.IsNullOrEmpty(message))
            {
                return;
            }

            try
            {
                BeginInvoke(new Action<string>(HandleInstanceMessage), message);
            }
            catch (InvalidOperationException)
            {
                // окно уже закрывается
            }
        }

        private void HandleInstanceMessage(string message)
        {
            if (IsDisposed || Disposing)
            {
                return;
            }

            if (message.StartsWith("link:", StringComparison.Ordinal))
            {
                var token = ShareLink.NormalizeToken(message.Substring(5));
                if (string.IsNullOrEmpty(token))
                {
                    return;
                }

                ShowWindow();

                if (_webReady)
                {
                    SendAppLink(token);
                }
                else
                {
                    _pendingLinkToken = token;
                }

                return;
            }

            ShowWindow();
        }

        private void ShowWindow()
        {
            if (WindowState == FormWindowState.Minimized)
            {
                WindowState = FormWindowState.Normal;
            }

            Show();
            Activate();
            BringToFront();
        }

        private void SendAppLink(string token)
        {
            Send(new Dictionary<string, object>
            {
                { "type", "app.link" },
                { "token", token }
            });
        }

        private static void ResetPartyLog()
        {
            try
            {
                var path = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "AnimeAgg",
                    "party.log");
                if (File.Exists(path))
                {
                    File.Delete(path);
                }
            }
            catch
            {
                // диагностический лог не должен ломать приложение
            }
        }

        private static void AppendPartyLog(string message)
        {
            try
            {
                var directory = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "AnimeAgg");
                Directory.CreateDirectory(directory);

                var path = Path.Combine(directory, "party.log");
                var info = new FileInfo(path);
                if (info.Exists && info.Length > 2L * 1024 * 1024)
                {
                    File.Delete(path);
                }

                File.AppendAllText(
                    path,
                    DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss.fff") + " " +
                    (message ?? string.Empty) + Environment.NewLine,
                    new System.Text.UTF8Encoding(false));
            }
            catch
            {
                // диагностический лог не должен ломать приложение
            }
        }

        private void Send(Dictionary<string, object> message)
        {
            if (!_webReady)
            {
                return;
            }

            Post(_json.Serialize(message));
        }

        private void Post(string json)
        {
            if (IsDisposed || Disposing)
            {
                return;
            }

            if (InvokeRequired)
            {
                try
                {
                    BeginInvoke(new Action<string>(Post), json);
                }
                catch (InvalidOperationException)
                {
                }

                return;
            }

            try
            {
                var core = _webView != null ? _webView.CoreWebView2 : null;
                core?.PostWebMessageAsJson(json);
            }
            catch (Exception ex)
            {
                Debug.WriteLine("[bridge] post failed: " + ex.Message);
            }
        }

        private static void OpenExternal(string url)
        {
            if (string.IsNullOrWhiteSpace(url))
            {
                return;
            }

            if (!url.StartsWith("http://", StringComparison.OrdinalIgnoreCase) &&
                !url.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
            {
                return;
            }

            try
            {
                Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
            }
            catch (Exception ex)
            {
                Debug.WriteLine("[openExternal] " + ex.Message);
            }
        }

        private async Task CaptureAsync(string path)
        {
            var deadline = DateTime.UtcNow.AddSeconds(45);
            while (!_firstPageRendered && DateTime.UtcNow < deadline)
            {
                await Task.Delay(250).ConfigureAwait(true);
            }

            // даём WebView2 догрузить обложки и видео
            await Task.Delay(2500).ConfigureAwait(true);

            if (!string.IsNullOrWhiteSpace(CaptureScript))
            {
                try
                {
                    await _webView.CoreWebView2.ExecuteScriptAsync(CaptureScript).ConfigureAwait(true);
                    await Task.Delay(CaptureDelayMs > 0 ? CaptureDelayMs : 2500).ConfigureAwait(true);
                }
                catch (Exception ex)
                {
                    Debug.WriteLine("[capture] script failed: " + ex.Message);
                }
            }

            try
            {
                var directory = Path.GetDirectoryName(path);
                if (!string.IsNullOrWhiteSpace(directory))
                {
                    Directory.CreateDirectory(directory);
                }

                using (var stream = File.Create(path))
                {
                    await _webView.CoreWebView2
                        .CapturePreviewAsync(CoreWebView2CapturePreviewImageFormat.Png, stream)
                        .ConfigureAwait(true);
                }

                Debug.WriteLine("[capture] saved: " + path);
            }
            catch (Exception ex)
            {
                Debug.WriteLine("[capture] failed: " + ex);
            }
            finally
            {
                Close();
            }
        }

        /* ----------------------------- Win32 -------------------------------------- */

        [StructLayout(LayoutKind.Sequential)]
        private struct POINT
        {
            public int X;
            public int Y;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct MINMAXINFO
        {
            public POINT ptReserved;
            public POINT ptMaxSize;
            public POINT ptMaxPosition;
            public POINT ptMinTrackSize;
            public POINT ptMaxTrackSize;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct RECT
        {
            public int Left;
            public int Top;
            public int Right;
            public int Bottom;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct MONITORINFO
        {
            public int cbSize;
            public RECT rcMonitor;
            public RECT rcWork;
            public int dwFlags;
        }

        [DllImport("user32.dll")]
        private static extern IntPtr MonitorFromWindow(IntPtr handle, int flags);

        [DllImport("user32.dll", CharSet = CharSet.Auto)]
        private static extern bool GetMonitorInfo(IntPtr hMonitor, ref MONITORINFO lpmi);

        [DllImport("user32.dll")]
        private static extern bool ReleaseCapture();

        [DllImport("user32.dll")]
        private static extern IntPtr SendMessage(IntPtr hWnd, int msg, IntPtr wParam, IntPtr lParam);

        [DllImport("dwmapi.dll")]
        private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attribute, ref int value, int size);
    }
}

