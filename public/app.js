/*
 * Copyright 2026 xcq0607, zues0077 (https://github.com/zues0077)
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */


const API_BASE = '';

function stringToColor(str) {
    if (!str) return 'var(--accent-primary)';
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
        hash = str.charCodeAt(i) + ((hash << 5) - hash);
    }
    const h = Math.abs(hash) % 360;
    return `hsl(${h}, 70%, 45%)`;
}

class App {
    constructor() {
        this.password = null;
        this.currentView = 'dashboard';
        this.users = [];
        this.configLoaded = false;
        this.systemCpuHistory = [];
        this.processCpuHistory = [];
        this.systemMemHistory = [];
        this.processMemHistory = [];
        this.monitorLabels = [];
        this.cpuChartInstance = null;
        this.memChartInstance = null;
        this.monitorTimer = null;
        this.init();
        this.initVersion();
    }

    init() {
        // 检查是否已登录
        const savedPassword = localStorage.getItem('lx_auth');
        if (savedPassword) {
            this.password = savedPassword;
            this.showApp();
            this.loadConfig(); // [新增] 初始化时加载配置，确保 configLoaded 标志位正确且持有环境变量数据
            this.loadDashboard();
        } else {
            this.initLoginScreenEffects();
        }

        // 绑定登录事件
        document.getElementById('login-btn')?.addEventListener('click', () => this.login());
        document.getElementById('admin-login-form')?.addEventListener('submit', (e) => {
            e.preventDefault();
            this.login();
        });
        document.getElementById('access-password')?.addEventListener('keypress', (e) => {
            if (e.key === 'Enter') this.login();
        });
        document.getElementById('toggle-pwd-btn')?.addEventListener('click', () => {
            const pwdInput = document.getElementById('access-password');
            const icon = document.querySelector('#toggle-pwd-btn i');
            if (pwdInput) {
                const isPassword = pwdInput.type === 'password';
                pwdInput.type = isPassword ? 'text' : 'password';
                if (icon) {
                    icon.className = isPassword ? 'fas fa-eye-slash text-indigo-400' : 'far fa-eye';
                }
            }
        });

        // 绑定退出登录
        document.getElementById('logout-btn')?.addEventListener('click', () => this.logout());

        // 绑定导航
        document.querySelectorAll('.nav-item').forEach(item => {
            item.addEventListener('click', (e) => {
                const view = item.dataset.view;
                if (view === 'music') return; // 播放器链接直接跳转，不拦截
                e.preventDefault();
                this.switchView(view);
            });
        });

        // 绑定快速操作
        document.querySelectorAll('.action-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                const action = btn.dataset.action;
                this.handleQuickAction(action);
            });
        });

        // 用户管理
        document.getElementById('add-user-btn')?.addEventListener('click', () => this.showAddUserModal());
        document.getElementById('refresh-users-btn')?.addEventListener('click', async () => {
            try {
                // 在重载前先保存配置
                await this.saveConfig(true);
                await this.request('/api/admin/reload', { method: 'POST' });
                this.loadUsers();
                this.loadDashboard();
                showSuccess('重载数据成功');
            } catch (err) {
                showError('重载数据失败: ' + err.message);
            }
        });
        // 新增：批量删除和全选
        document.getElementById('batch-delete-users-btn')?.addEventListener('click', () => this.batchDeleteUsers());
        document.getElementById('select-all-users')?.addEventListener('change', (e) => this.toggleAllUsers(e.target.checked));

        // 新增：用户名、密码修改模态框事件
        document.getElementById('save-password-btn')?.addEventListener('click', () => this.saveNewPassword());
        document.getElementById('save-rename-user-btn')?.addEventListener('click', () => this.saveRenameUser());

        // 用户配置自定义目录相关事件
        document.getElementById('user-custom-dir-enable-toggle')?.addEventListener('change', (e) => {
            const container = document.getElementById('user-custom-dir-container');
            if (e.target.checked) {
                container?.classList.remove('hidden');
                this.validateUserCustomDirState();
            } else {
                container?.classList.add('hidden');
                this.setUserConfigConfirmBtnState(true);
            }
        });

        document.getElementById('user-custom-dir-input')?.addEventListener('input', () => {
            this.setUserConfigConfirmBtnState(false);
            const statusEl = document.getElementById('user-custom-dir-status');
            if (statusEl) {
                statusEl.textContent = '目录路径已修改，请点击右侧「检测」验证可用性';
                statusEl.style.color = 'var(--text-secondary, #94a3b8)';
            }
        });

        document.getElementById('test-user-custom-dir-btn')?.addEventListener('click', () => this.testUserCustomDir());

        // 绑定所有模态框关闭按钮
        document.querySelectorAll('.modal-close').forEach(btn => {
            btn.addEventListener('click', () => {
                document.getElementById('edit-password-modal')?.classList.add('hidden');
                document.getElementById('rename-user-modal')?.classList.add('hidden');
                document.getElementById('modal')?.classList.add('hidden');
            });
        });

        document.getElementById('restart-server-btn')?.addEventListener('click', () => {
            this.restartServer()
        })

        // 数据查看
        document.getElementById('refresh-data-btn')?.addEventListener('click', () => this.loadUserData());
        document.getElementById('data-user-select')?.addEventListener('change', () => this.loadUserData());

        // 配置管理
        document.getElementById('config-form')?.addEventListener('submit', (e) => {
            e.preventDefault();
            this.saveConfig();
        });
        // [方案甲] Subsonic 独立视图的保存
        document.getElementById('subsonic-form')?.addEventListener('submit', (e) => {
            e.preventDefault();
            this.saveConfig();
        });
        document.getElementById('reload-config-btn')?.addEventListener('click', async () => {
            await this.saveConfig(true);
            this.loadConfig();
        });
        document.querySelector('input[name="user.enablePublicFavorites"]')?.addEventListener('change', () => {
            this.togglePublicNonAdminAccessVisibility();
        });
        document.querySelector('input[name="user.enablePublicRestriction"]')?.addEventListener('change', () => {
            this.togglePublicNonAdminLocalMusicVisibility();
        });
        document.querySelector('input[name="subsonic.publicLeaderboards"]')?.addEventListener('change', () => {
            this.toggleSubsonicLeaderboardVisibility();
        });
        document.querySelector('input[name="webdav.enable"]')?.addEventListener('change', () => {
            this.toggleWebdavVisibility();
        });
        this.initTagSelectors();

        // 平台账号开关：改完立即落盘，不跟随「保存配置」按钮
        // （账号开关与 Cookie 都走独立接口，避免被 config.js 备份带上云）
        document.getElementById('music-acc-enabled')?.addEventListener('change', () => {
            this.saveMusicAccountConfig();
        });
        document.getElementById('music-acc-priority')?.addEventListener('change', () => {
            this.saveMusicAccountConfig();
        });
        document.getElementById('music-acc-timeout')?.addEventListener('change', () => {
            this.saveMusicAccountConfig();
        });

        // 日志查看
        document.getElementById('refresh-logs-btn')?.addEventListener('click', () => this.loadLogs());
        document.getElementById('log-type-select')?.addEventListener('change', () => this.loadLogs());
        document.getElementById('logs-auto-refresh-toggle')?.addEventListener('change', (e) => {
            if (e.target.checked) this.startLogsAutoRefresh();
            else this.stopLogsAutoRefresh();
        });

        // 模态框
        document.querySelector('.modal-close')?.addEventListener('click', () => this.closeModal());
        document.getElementById('modal')?.addEventListener('click', (e) => {
            if (e.target.id === 'modal') this.closeModal();
        });
        document.getElementById('data-user-select')?.addEventListener('change', () => this.loadUserData());

        // 快照管理用户选择事件
        // document.getElementById('snapshot-user-select')?.addEventListener('change', () => this.loadSnapshots());
        // WebDAV 和文件管理器
        this.bindWebDAVEvents();
        this.bindFileManagerEvents();

        // PWA 安装事件
        this.deferredPrompt = null;
        window.addEventListener('beforeinstallprompt', (e) => {
            e.preventDefault();
            this.deferredPrompt = e;
            const installBtn = document.getElementById('install-pwa-btn');
            if (installBtn) {
                installBtn.style.display = 'inline-flex';
                installBtn.addEventListener('click', () => this.installPWA());
            }
        });

        // [新增] 绑定上传事件
        document.getElementById('snapshot-upload-input')?.addEventListener('change', (e) => this.handleSnapshotUpload(e));

        // Mobile Menu Events
        this.initMobileEvents();
    }

    initMobileEvents() {
        const mobileMenuBtn = document.getElementById('mobile-menu-btn');
        const mobileSidebarOverlay = document.getElementById('mobile-sidebar-overlay');
        const sidebar = document.querySelector('.sidebar');

        const toggleSidebar = () => {
            sidebar.classList.toggle('active');
            mobileSidebarOverlay.classList.toggle('active');
            if (mobileSidebarOverlay.classList.contains('active')) {
                mobileSidebarOverlay.classList.remove('hidden');
            } else {
                // Wait for animation to finish before hiding
                setTimeout(() => {
                    if (!mobileSidebarOverlay.classList.contains('active')) {
                        mobileSidebarOverlay.classList.add('hidden');
                    }
                }, 300);
            }
        };

        if (mobileMenuBtn) {
            mobileMenuBtn.addEventListener('click', toggleSidebar);
        }

        if (mobileSidebarOverlay) {
            mobileSidebarOverlay.addEventListener('click', toggleSidebar);
        }

        // Close on nav click (mobile only)
        document.querySelectorAll('.nav-item').forEach(item => {
            item.addEventListener('click', () => {
                if (window.innerWidth <= 768 && sidebar && sidebar.classList.contains('active')) {
                    toggleSidebar();
                }
            });
        });
    }

    async installPWA() {
        if (!this.deferredPrompt) return;
        this.deferredPrompt.prompt();
        const { outcome } = await this.deferredPrompt.userChoice;
        console.log(`User response to the install prompt: ${outcome}`);
        this.deferredPrompt = null;
        document.getElementById('install-pwa-btn').style.display = 'none';
    }

    initLoginScreenEffects() {
        if (this._loginEffectsInited) return;
        this._loginEffectsInited = true;

        // 鼠标微光跟随
        const cursorGlow = document.getElementById('admin-cursor-glow');
        if (cursorGlow) {
            window.addEventListener('mousemove', (e) => {
                cursorGlow.style.left = e.clientX + 'px';
                cursorGlow.style.top = e.clientY + 'px';
            });
        }

        // 升腾浮动图标 (服务器/安全/音乐/数据)
        const container = document.getElementById('admin-notes-container');
        if (container) {
            container.innerHTML = '';
            const icons = [
                'fa-server',
                'fa-shield-halved',
                'fa-bolt',
                'fa-music',
                'fa-database',
                'fa-network-wired',
                'fa-cloud',
                'fa-sliders',
                'fa-compact-disc',
                'fa-lock',
                'fa-chart-line',
                'fa-key',
                'fa-wave-square',
                'fa-wifi',
                'fa-headphones'
            ];
            const count = 26;
            for (let i = 0; i < count; i++) {
                const item = document.createElement('i');
                const icon = icons[Math.floor(Math.random() * icons.length)];
                const sizeClass = ['text-xs', 'text-sm', 'text-base', 'text-lg', 'text-xl', 'text-2xl'][Math.floor(Math.random() * 6)];
                item.className = `fas ${icon} admin-floating-note ${sizeClass}`;
                item.style.left = `${Math.random() * 95}%`;
                
                const duration = 12 + Math.random() * 12;
                const delay = Math.random() * duration;
                item.style.animationDuration = `${duration}s`;
                item.style.animationDelay = `-${delay}s`;
                container.appendChild(item);
            }
        }

        // Canvas 动态星尘微光粒子
        const canvas = document.getElementById('admin-particles-canvas');
        if (canvas) {
            const ctx = canvas.getContext('2d');
            let width = (canvas.width = window.innerWidth);
            let height = (canvas.height = window.innerHeight);

            window.addEventListener('resize', () => {
                width = canvas.width = window.innerWidth;
                height = canvas.height = window.innerHeight;
            });

            const particles = [];
            const particleCount = 28;

            for (let i = 0; i < particleCount; i++) {
                particles.push({
                    x: Math.random() * width,
                    y: Math.random() * height,
                    radius: Math.random() * 2 + 0.8,
                    color: Math.random() > 0.5 ? 'rgba(99, 102, 241, ' : 'rgba(6, 182, 212, ',
                    alpha: Math.random() * 0.45 + 0.1,
                    speedY: Math.random() * 0.4 + 0.15,
                    speedX: (Math.random() - 0.5) * 0.2,
                    pulse: Math.random() * Math.PI,
                });
            }

            const animateParticles = () => {
                if (document.getElementById('login-overlay')?.classList.contains('hidden')) return;
                ctx.clearRect(0, 0, width, height);
                for (const p of particles) {
                    p.y -= p.speedY;
                    p.x += p.speedX;
                    p.pulse += 0.02;

                    if (p.y < -10) {
                        p.y = height + 10;
                        p.x = Math.random() * width;
                    }
                    if (p.x < -10) p.x = width + 10;
                    if (p.x > width + 10) p.x = -10;

                    const currentAlpha = p.alpha * (0.6 + 0.4 * Math.sin(p.pulse));
                    ctx.beginPath();
                    ctx.arc(p.x, p.y, p.radius, 0, Math.PI * 2);
                    ctx.fillStyle = p.color + currentAlpha + ')';
                    ctx.shadowBlur = 8;
                    ctx.shadowColor = p.color + '0.5)';
                    ctx.fill();
                }
                requestAnimationFrame(animateParticles);
            };
            animateParticles();
        }

        // 动态设置后台登录卡片标题为配置的服务器名称 (serverName)
        const loginTitleEl = document.getElementById('admin-login-title');
        if (loginTitleEl && window.CONFIG && window.CONFIG.serverName) {
            loginTitleEl.textContent = window.CONFIG.serverName;
        }

        setTimeout(() => {
            document.getElementById('access-password')?.focus();
        }, 150);
    }

    async login() {
        const pwdInput = document.getElementById('access-password');
        const password = pwdInput ? pwdInput.value : '';
        const errorEl = document.getElementById('login-error');
        const errorBox = document.getElementById('login-error-box');
        const card = document.getElementById('admin-login-card');
        const btn = document.getElementById('login-btn');
        const btnText = document.getElementById('login-btn-text');

        const showError = (msg) => {
            if (errorEl) errorEl.textContent = msg;
            if (errorBox) errorBox.classList.remove('hidden');
            if (card) {
                card.classList.remove('shake-active');
                void card.offsetWidth;
                card.classList.add('shake-active');
                setTimeout(() => card.classList.remove('shake-active'), 450);
            }
        };

        if (!password) {
            showError('请输入管理员访问密码');
            pwdInput?.focus();
            return;
        }

        if (errorBox) errorBox.classList.add('hidden');
        if (btn) btn.disabled = true;
        const origIcon = btn?.querySelector('i')?.className || 'fas fa-right-to-bracket text-sm';
        if (btn?.querySelector('i')) btn.querySelector('i').className = 'fas fa-spinner fa-spin text-sm';
        if (btnText) btnText.textContent = '验证凭据中...';

        try {
            const res = await this.request('/api/login', {
                method: 'POST',
                body: JSON.stringify({ password })
            });

            if (res.success) {
                if (btn?.querySelector('i')) btn.querySelector('i').className = 'fas fa-check-circle text-sm';
                if (btnText) btnText.textContent = '验证成功，正在进入...';
                if (btn) {
                    btn.classList.remove('admin-btn-submit');
                    btn.classList.add('bg-emerald-600');
                }

                if (card) {
                    card.style.transform = 'scale(0.95)';
                    card.style.opacity = '0.3';
                }

                this.password = password;
                localStorage.setItem('lx_auth', password);
                setTimeout(() => {
                    this.showApp();
                    this.loadDashboard();
                }, 260);
            } else {
                showError('密码错误，请重新输入');
                if (btn) {
                    btn.disabled = false;
                    if (btn.querySelector('i')) btn.querySelector('i').className = origIcon;
                }
                if (btnText) btnText.textContent = '登录控制台';
                pwdInput?.focus();
            }
        } catch (err) {
            showError('登录失败，请检查服务端连接');
            if (btn) {
                btn.disabled = false;
                if (btn.querySelector('i')) btn.querySelector('i').className = origIcon;
            }
            if (btnText) btnText.textContent = '登录控制台';
            pwdInput?.focus();
        }
    }

    logout() {
        localStorage.removeItem('lx_auth');
        location.reload();
    }

    showApp() {
        document.getElementById('login-overlay').classList.add('hidden');
        document.getElementById('app').classList.remove('hidden');
    }

    async switchView(viewName) {
        // 更新导航状态
        document.querySelectorAll('.nav-item').forEach(item => {
            item.classList.toggle('active', item.dataset.view === viewName);
        });

        // 切换视图
        document.querySelectorAll('.view').forEach(view => {
            view.classList.toggle('active', view.id === `view-${viewName}`);
        });

        // 更新标题
        const titles = {
            dashboard: '仪表盘',
            users: '用户管理',
            accounts: '平台账号',
            data: '数据查看',
            config: '系统配置',
            subsonic: 'Subsonic',
            logs: '系统日志',
            webdav: 'WebDAV同步',
            files: '文件管理',
            snapshots: '快照管理',
            about: '关于'
        };
        document.getElementById('page-title').textContent = titles[viewName] || viewName;

        this.currentView = viewName;

        // 加载对应数据
        switch (viewName) {
            case 'dashboard':
                this.loadDashboard();
                break;
            case 'users':
                this.loadUsers();
                break;
            case 'data':
                this.loadUserData();
                break;
            case 'config':
            case 'subsonic': // [方案甲] Subsonic 独立视图与系统配置共用同一份 /api/config
                this.loadConfig();
                break;
            case 'accounts':
                this.refreshMusicAccounts();
                void this.refreshTingNas();
                void this.refreshTingGateway();
                break;
            case 'logs':
                this.loadLogs();
                this.startLogsAutoRefresh();
                break;
            case 'webdav':
                try {
                    const status = await this.request('/api/status');
                    this.checkWebDAVConfig(status.isWebDAVConfigured);
                    this.loadSyncLogs();
                } catch (e) {
                    console.error('Failed to check webdav status:', e);
                }
                break;
            case 'backups':
            case 'snapshots':
                if (this.currentBackupTab === 'snapshot') {
                    this.loadSnapshots();
                } else {
                    this.loadConfigBackups();
                }
                break;
            case 'about':
                this.loadAbout();
                break;
            case 'files':
                // 跳转到新的 elFinder 文件管理器 (相对路径)
                window.location.href = 'filemanager.html';
                return;
            case 'music':
                window.location.href = (window.CONFIG && window.CONFIG['player.path']) || '/';
                return;
        }

        if (viewName !== 'logs') {
            this.stopLogsAutoRefresh();
        }
    }

    handleQuickAction(action) {
        switch (action) {
            case 'add-user':
                this.switchView('users');
                setTimeout(() => this.showAddUserModal(), 100);
                break;
            case 'view-logs':
                this.switchView('logs');
                break;
            case 'edit-config':
                this.switchView('config');
                break;
        }
    }

    async loadAbout() {
        const container = document.getElementById('about-content');
        if (!container) return;

        try {
            const response = await fetch('/about.md');
            if (!response.ok) throw new Error('Failed to load about.md');
            const text = await response.text();

            // Render Markdown or HTML directly
            const version = (window.CONFIG && window.CONFIG.version) || 'v1.0.0';
            const buildHash = (window.CONFIG && window.CONFIG.buildHash) || 'unknown';
            let content = text.replace(/{{version}}/g, version);
            content = content.replace(/{{buildHash}}/g, buildHash);

            if (content.trim().startsWith('<style') || content.trim().startsWith('<div') || content.trim().startsWith('<')) {
                container.innerHTML = content;
            } else if (window.marked) {
                container.innerHTML = window.marked.parse(content);
            } else {
                container.innerText = content;
            }
        } catch (e) {
            console.error('Failed to load about content:', e);
            container.innerHTML = '<p style="color: var(--accent-error); text-align: center;">加载关于页面失败</p>';
        }
    }

    checkForUpdates() {
        if (window.LxNotification && window.LxNotification.checkUpdates) {
            window.LxNotification.checkUpdates(true);
        } else {
            showInfo('通知服务未就绪，请稍后重试');
        }
    }

    initVersion() {
        if (window.CONFIG && window.CONFIG.version) {
            const versionEl = document.getElementById('console-version');
            if (versionEl) {
                versionEl.textContent = window.CONFIG.version;
                versionEl.classList.remove('hidden');
            }
            const sidebarVersionEl = document.getElementById('sidebar-version');
            if (sidebarVersionEl) {
                sidebarVersionEl.textContent = window.CONFIG.version;
                sidebarVersionEl.classList.remove('hidden');
            }
        }
        if (window.CONFIG && window.CONFIG.serverName) {
            document.title = window.CONFIG.serverName + ' - 管理控制台';
            const loginTitleEl = document.getElementById('admin-login-title');
            if (loginTitleEl) {
                loginTitleEl.textContent = window.CONFIG.serverName;
            }
        }
        // 初始化播放器链接
        const navPlayerLink = document.getElementById('nav-player-link');
        if (navPlayerLink && window.CONFIG && window.CONFIG['player.path']) {
            navPlayerLink.href = window.CONFIG['player.path'];
        }
    }

    async loadDashboard() {
        this.updateGreeting();
        try {
            const status = await this.request('/api/status');

            // 更新顶部概览卡片
            document.getElementById('stat-users').textContent = status.users;
            document.getElementById('stat-devices').textContent = status.devices;
            document.getElementById('stat-cpu').textContent = status.cpuUsage + '%';
            document.getElementById('stat-memory').textContent = this.formatFileSize(status.memory);

            // 实时监控详情
            this.updateMonitorUI(status);

            // 加载用户列表
            const users = await this.request('/api/users');
            this.allUsers = users;
            this.renderAllUserSelectors();

            // 启动定时刷新
            this.startMonitor();

        } catch (err) {
            console.error('Failed to load dashboard:', err);
        }
    }

    updateGreeting() {
        const hour = new Date().getHours();
        let greeting = '你好';
        if (hour < 6) greeting = '深夜好';
        else if (hour < 9) greeting = '早安';
        else if (hour < 12) greeting = '上午好';
        else if (hour < 14) greeting = '中午好';
        else if (hour < 18) greeting = '下午好';
        else if (hour < 22) greeting = '晚上好';
        else greeting = '深夜好';

        const greetingEl = document.getElementById('greeting-text');
        if (greetingEl) greetingEl.textContent = greeting;

        const dateEl = document.getElementById('dashboard-date');
        if (dateEl) {
            const options = { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' };
            dateEl.textContent = '今天是 ' + new Date().toLocaleDateString('zh-CN', options);
        }
    }

    startMonitor() {
        if (this.monitorTimer) return;
        this.monitorTimer = setInterval(async () => {
            if (this.currentView !== 'dashboard' || !this.password) {
                clearInterval(this.monitorTimer);
                this.monitorTimer = null;
                return;
            }
            try {
                const status = await this.request('/api/status');
                this.updateMonitorUI(status);
            } catch (e) {
                console.error('Monitor refresh failed:', e);
            }
        }, 3000);
    }

    updateMonitorUI(status) {
        // --- CPU 监控 ---
        const sysCpuVal = parseFloat(status.cpuUsage) || 0;
        const procCpuVal = parseFloat(status.processCpuUsage) || 0;

        // 顶部概览
        const statCpu = document.getElementById('stat-cpu');
        const statProcCpu = document.getElementById('stat-process-cpu');
        if (statCpu) statCpu.textContent = sysCpuVal.toFixed(2) + '%';
        if (statProcCpu) statProcCpu.textContent = procCpuVal.toFixed(2) + '%';

        // 详情面板
        const cpuProgress = document.getElementById('monitor-cpu-progress');
        const sysCpuText = document.getElementById('monitor-cpu-val');
        const procCpuText = document.getElementById('monitor-process-cpu-val');
        if (cpuProgress) cpuProgress.style.width = Math.max(sysCpuVal, procCpuVal) + '%';
        if (sysCpuText) sysCpuText.textContent = sysCpuVal.toFixed(2) + '%';
        if (procCpuText) procCpuText.textContent = procCpuVal.toFixed(2) + '%';

        const nowStr = new Date().toLocaleTimeString('zh-CN', { hour12: false });
        this.monitorLabels.push(nowStr);
        this.systemCpuHistory.push(sysCpuVal);
        this.processCpuHistory.push(procCpuVal);
        if (this.systemCpuHistory.length > 20) {
            this.monitorLabels.shift();
            this.systemCpuHistory.shift();
            this.processCpuHistory.shift();
        }
        this.updateChart('cpu', 'cpu-chart-canvas', this.monitorLabels, [
            {
                label: '系统 CPU (%)',
                data: this.systemCpuHistory,
                borderColor: '#3b82f6',
                backgroundColor: 'rgba(59, 130, 246, 0.15)',
                borderWidth: 2,
                pointRadius: 2,
                pointHoverRadius: 5,
                tension: 0.35,
                fill: true
            },
            {
                label: '本服务 CPU (%)',
                data: this.processCpuHistory,
                borderColor: '#c084fc',
                backgroundColor: 'rgba(192, 132, 252, 0.08)',
                borderWidth: 2,
                pointRadius: 2,
                pointHoverRadius: 5,
                tension: 0.35,
                fill: true
            }
        ]);

        // --- 内存监控 ---
        const sysMemVal = parseFloat(status.systemMemoryUsage) || 0;
        const procMemVal = parseFloat(status.processMemoryUsage) || 0;

        // 顶部概览
        const statMemPerc = document.getElementById('stat-memory-percent');
        const statProcMemPerc = document.getElementById('stat-process-memory-percent');
        const statMemAbs = document.getElementById('stat-memory');
        if (statMemPerc) statMemPerc.textContent = sysMemVal.toFixed(2) + '%';
        if (statProcMemPerc) statProcMemPerc.textContent = procMemVal.toFixed(2) + '%';
        if (statMemAbs) {
            const usedBytes = (status.totalMemory || 0) - (status.freeMemory || 0);
            statMemAbs.textContent = `${this.formatFileSize(status.memory || 0)} / 系统已用 ${this.formatFileSize(usedBytes)}`;
        }

        // 详情面板
        const memProgress = document.getElementById('monitor-mem-progress');
        const sysMemText = document.getElementById('monitor-mem-val');
        const procMemText = document.getElementById('monitor-process-mem-val');
        if (memProgress) memProgress.style.width = Math.min(100, Math.max(sysMemVal, procMemVal)) + '%';
        if (sysMemText) sysMemText.textContent = sysMemVal.toFixed(2) + '%';
        if (procMemText) procMemText.textContent = procMemVal.toFixed(2) + '%';

        // 内存面板副标题详细信息
        const memTotalText = document.getElementById('monitor-mem-total-text');
        if (memTotalText && status.totalMemory) {
            const totalMb = (status.totalMemory / 1024 / 1024 / 1024).toFixed(1);
            memTotalText.textContent = `总容量 ${totalMb} GB · 服务占用 ${this.formatFileSize(status.memory || 0)}`;
        }

        this.systemMemHistory.push(sysMemVal);
        this.processMemHistory.push(procMemVal);
        if (this.systemMemHistory.length > 20) {
            this.systemMemHistory.shift();
            this.processMemHistory.shift();
        }
        this.updateChart('mem', 'mem-chart-canvas', this.monitorLabels, [
            {
                label: '系统内存 (%)',
                data: this.systemMemHistory,
                borderColor: '#10b981',
                backgroundColor: 'rgba(16, 185, 129, 0.15)',
                borderWidth: 2,
                pointRadius: 2,
                pointHoverRadius: 5,
                tension: 0.35,
                fill: true
            },
            {
                label: '本服务内存 (%)',
                data: this.processMemHistory,
                borderColor: '#60a5fa',
                backgroundColor: 'rgba(96, 165, 250, 0.08)',
                borderWidth: 2,
                pointRadius: 2,
                pointHoverRadius: 5,
                tension: 0.35,
                fill: true
            }
        ]);

        // --- 状态与概览更新 ---
        const statUsers = document.getElementById('stat-users');
        const statDevices = document.getElementById('stat-devices');
        const statUptime = document.getElementById('stat-uptime');
        if (statUsers) statUsers.textContent = status.users;
        if (statDevices) statDevices.textContent = status.devices;
        if (statUptime) statUptime.textContent = this.formatUptime(status.uptime);

        // 更新硬件详情
        const statCpuInfo = document.getElementById('stat-cpu-info');
        if (statCpuInfo) {
            const speedGhz = (status.cpuSpeed / 1000).toFixed(1);
            statCpuInfo.textContent = `${status.cpus} 核 · 频速 ${speedGhz} GHz`;
        }

        const cpuModelText = document.getElementById('monitor-cpu-model-text');
        if (cpuModelText && status.cpuModel) {
            cpuModelText.textContent = `${status.cpus} Cores @ ${status.cpuModel}`;
        }

        // 更新音源总数与 WebDAV 运行标徽
        const statSourcesInfo = document.getElementById('stat-sources-info');
        if (statSourcesInfo && status.sourcesCount !== undefined) {
            statSourcesInfo.textContent = `已挂载自定义源: ${status.sourcesCount} 个`;
        }

        const webdavPill = document.getElementById('dash-webdav-status-pill');
        if (webdavPill) {
            if (status.isWebDAVConfigured) {
                webdavPill.textContent = 'WebDAV 已就绪';
                webdavPill.style.background = 'rgba(16, 185, 129, 0.15)';
                webdavPill.style.color = '#34d399';
                webdavPill.style.borderColor = 'rgba(16, 185, 129, 0.3)';
            } else {
                webdavPill.textContent = 'WebDAV 未配置';
                webdavPill.style.background = 'rgba(245, 158, 11, 0.15)';
                webdavPill.style.color = '#fbbf24';
                webdavPill.style.borderColor = 'rgba(245, 158, 11, 0.3)';
            }
        }
    }

    updateChart(type, canvasId, labels, datasets) {
        if (typeof Chart === 'undefined') return;
        const canvas = document.getElementById(canvasId);
        if (!canvas) return;

        let chartInstance = type === 'cpu' ? this.cpuChartInstance : this.memChartInstance;

        // 计算当前数据集合中的最大值，用于自适应纵轴
        let maxVal = 0;
        datasets.forEach(ds => {
            ds.data.forEach(v => {
                if (typeof v === 'number' && v > maxVal) maxVal = v;
            });
        });

        // 动态量程：至少留 20% 余量，最少设为 10%，封顶 100%
        let suggestedMax = Math.min(100, Math.max(10, Math.ceil((maxVal * 1.25) / 5) * 5));

        if (!chartInstance) {
            const ctx = canvas.getContext('2d');
            chartInstance = new Chart(ctx, {
                type: 'line',
                data: {
                    labels: [...labels],
                    datasets: datasets
                },
                options: {
                    responsive: true,
                    maintainAspectRatio: false,
                    animation: false,
                    interaction: {
                        intersect: false,
                        mode: 'index'
                    },
                    plugins: {
                        legend: {
                            display: false
                        },
                        tooltip: {
                            backgroundColor: 'rgba(15, 23, 42, 0.92)',
                            titleColor: '#e2e8f0',
                            bodyColor: '#cbd5e1',
                            borderColor: 'rgba(255, 255, 255, 0.12)',
                            borderWidth: 1,
                            padding: 10,
                            boxPadding: 4,
                            usePointStyle: true,
                            callbacks: {
                                label: function (context) {
                                    return ` ${context.dataset.label}: ${Number(context.parsed.y).toFixed(2)}%`;
                                }
                            }
                        }
                    },
                    scales: {
                        x: {
                            display: true,
                            grid: {
                                color: 'rgba(255, 255, 255, 0.04)',
                                drawBorder: false
                            },
                            ticks: {
                                color: 'rgba(255, 255, 255, 0.35)',
                                font: { size: 10 },
                                maxTicksLimit: 6,
                                maxRotation: 0
                            }
                        },
                        y: {
                            display: true,
                            suggestedMin: 0,
                            suggestedMax: suggestedMax,
                            grid: {
                                color: 'rgba(255, 255, 255, 0.05)',
                                drawBorder: false
                            },
                            ticks: {
                                color: 'rgba(255, 255, 255, 0.4)',
                                font: { size: 10 },
                                callback: function (value) {
                                    return value + '%';
                                },
                                maxTicksLimit: 5
                            }
                        }
                    }
                }
            });

            if (type === 'cpu') this.cpuChartInstance = chartInstance;
            else this.memChartInstance = chartInstance;
        } else {
            chartInstance.data.labels = [...labels];
            datasets.forEach((ds, i) => {
                if (chartInstance.data.datasets[i]) {
                    chartInstance.data.datasets[i].data = [...ds.data];
                }
            });
            // 动态调节刻度范围
            chartInstance.options.scales.y.suggestedMax = suggestedMax;
            chartInstance.update('none'); // 无多余全量动画，保持平滑高频刷新
        }
    }


    renderAllUserSelectors() {
        this.renderUserDropdown('data');
        this.renderUserDropdown('snapshot');

        // 如果当前没有选择用户，在内容区展示选择网格
        if (!document.getElementById('data-user-select').value) {
            this.renderUserSelectionGrid('data');
        }
        if (!document.getElementById('snapshot-user-select').value) {
            this.renderUserSelectionGrid('snapshot');
        }
    }

    toggleUserDropdown(type) {
        const selector = document.getElementById(`${type}-user-selector`);
        const dropdown = document.getElementById(`${type}-user-dropdown`);
        const isOpen = !dropdown.classList.contains('hidden');

        // 关闭所有其他的
        document.querySelectorAll('.selector-dropdown').forEach(d => d.classList.add('hidden'));
        document.querySelectorAll('.custom-user-selector').forEach(s => s.classList.remove('open'));

        if (!isOpen) {
            dropdown.classList.remove('hidden');
            selector.classList.add('open');
        }
    }

    renderUserDropdown(type) {
        const dropdown = document.getElementById(`${type}-user-dropdown`);
        if (!dropdown || !this.allUsers) return;

        const currentSelected = document.getElementById(`${type}-user-select`).value;

        dropdown.innerHTML = this.allUsers.map(user => {
            const isPublic = user.name === '_open';
            const displayName = isPublic ? '公开用户 (_open)' : this.escapeHtml(user.name);
            const avatarChar = isPublic ? '🌐' : this.escapeHtml(user.name.charAt(0).toUpperCase());
            const avatarStyle = isPublic ? 'background: linear-gradient(135deg, #10b981, #059669); font-size:12px;' : '';
            return `
            <div class="dropdown-item ${user.name === currentSelected ? 'active' : ''}" 
                 onclick="app.selectUser('${type}', '${this.escapeHtml(user.name)}')">
                <div class="dropdown-avatar" style="${avatarStyle}">${avatarChar}</div>
                <span>${displayName}</span>
                ${user.name === currentSelected ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" style="width:14px;height:14px;margin-left:auto;"><polyline points="20 6 9 17 4 12"></polyline></svg>' : ''}
            </div>
        `}).join('');
    }

    renderUserSelectionGrid(type) {
        const container = type === 'data' ? document.getElementById('data-content') : document.getElementById('snapshots-list');
        if (!container || !this.allUsers) return;

        // 特殊处理：如果是数据查看视图，且没有选择用户，stats 区域也需要清空
        if (type === 'data') {
            document.getElementById('data-stats').innerHTML = '';
            const tabs = document.getElementById('data-tabs-container');
            if (tabs) tabs.classList.add('hidden');
        }

        const totalCount = this.allUsers.length;
        const hintTitle = type === 'data' ? '选择用户以查看歌单与数据' : '选择用户以管理快照备份';
        container.innerHTML = `
            <div class="user-selection-header fade-in">
                <div class="user-select-hint">
                    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
                        <circle cx="12" cy="12" r="10"/>
                        <line x1="12" y1="16" x2="12" y2="12"/>
                        <line x1="12" y1="8" x2="12.01" y2="8"/>
                    </svg>
                    <span>${hintTitle}（共 ${totalCount} 位用户）</span>
                </div>
            </div>
            <div class="user-selection-grid fade-in">
                ${this.allUsers.map(user => {
            const isPublic = user.name === '_open';
            const displayName = isPublic ? '公开用户 (_open)' : this.escapeHtml(user.name);
            const roleText = isPublic ? '公共数据与歌单' : '用户数据';
            const avatarStyle = isPublic ? 'background: linear-gradient(135deg, #10b981, #059669); font-size: 1.5rem;' : '';
            const avatarHtml = isPublic ? '🌐' : this.escapeHtml(user.name.charAt(0).toUpperCase());
            return `
                    <div class="user-select-card" onclick="app.selectUser('${type}', '${this.escapeHtml(user.name)}')">
                        <div class="avatar" style="${avatarStyle}">${avatarHtml}</div>
                        <div class="name">${displayName}</div>
                        <div class="role">${roleText}</div>
                    </div>
                `}).join('')}
            </div>
        `;
    }

    selectUser(type, username) {
        const input = document.getElementById(`${type}-user-select`);
        const title = document.querySelector(`#${type}-user-selector .selected-username`);

        input.value = username;
        title.textContent = username === '_open' ? '公开用户 (_open)' : username;

        // 关闭下拉
        document.getElementById(`${type}-user-dropdown`).classList.add('hidden');
        document.getElementById(`${type}-user-selector`).classList.remove('open');

        // 刷新下拉列表显示状态
        this.renderUserDropdown(type);

        // 加载数据
        if (type === 'data') {
            this.loadUserData();
        } else {
            this.loadSnapshots();
        }
    }

    async loadUsers() {
        try {
            const users = await this.request('/api/users');
            this.users = users.filter(u => u.name !== '_open');
            this.renderUsers();
        } catch (err) {
            console.error('Failed to load users:', err);
        }
    }

    async batchDeleteUsers() {
        const checked = document.querySelectorAll('.user-checkbox:checked');
        // 使用 data-index 获取对应的用户对象
        const names = Array.from(checked).map(cb => {
            const index = parseInt(cb.dataset.index);
            return this.users[index]?.name;
        }).filter(name => name); // 过滤掉无效的 name

        if (!names.length) return;

        // 显示自定义确认对话框
        const deleteData = await this.showBatchDeleteUserDialog(names.length);
        if (deleteData === null) return; // 用户取消

        try {
            await this.request('/api/users', {
                method: 'DELETE',
                body: JSON.stringify({ names, deleteData })
            });
            this.loadUsers();
            showSuccess('批量删除成功');
        } catch (err) {
            showError('删除失败: ' + err.message);
        }
    }

    // 显示批量删除用户确认对话框
    async showBatchDeleteUserDialog(count) {
        return new Promise((resolve) => {
            const modal = document.getElementById('modal');
            const modalTitle = document.getElementById('modal-title');
            const modalBody = document.getElementById('modal-body');

            modalTitle.textContent = '批量删除用户确认';
            modalBody.innerHTML = `
                <div style="padding: 1rem 0;">
                    <p style="margin-bottom: 1rem; font-size: 1rem;">确定要删除选中的 <strong>${count}</strong> 个用户吗？</p>
                    <div class="form-group" style="margin-top: 1.5rem;">
                        <label class="checkbox-label" style="display: flex; align-items: center; cursor: pointer;">
                            <input type="checkbox" id="batch-delete-user-data-checkbox" style="margin-right: 0.5rem;">
                            <span>同时删除用户数据文件夹</span>
                        </label>
                        <small style="color: var(--text-secondary); display: block; margin-top: 0.5rem; margin-left: 1.5rem;">
                            ⚠️ 勾选后将永久删除所有选中用户的数据（歌单、收藏等），不可恢复！
                        </small>
                    </div>
                </div>
                <div class="form-actions" style="margin-top: 1.5rem;">
                    <button type="button" class="btn-primary" id="confirm-batch-delete-users">确认删除</button>
                    <button type="button" class="btn-secondary" id="cancel-batch-delete-users">取消</button>
                </div>
            `;

            modal.classList.remove('hidden');

            document.getElementById('confirm-batch-delete-users').addEventListener('click', () => {
                const deleteData = document.getElementById('batch-delete-user-data-checkbox').checked;
                modal.classList.add('hidden');
                resolve(deleteData);
            });

            document.getElementById('cancel-batch-delete-users').addEventListener('click', () => {
                modal.classList.add('hidden');
                resolve(null);
            });
        });
    }
    // 全选/取消全选用户
    toggleAllUsers(checked) {
        const checkboxes = document.querySelectorAll('.user-checkbox');
        checkboxes.forEach(cb => {
            cb.checked = checked;
        });
        this.updateUserBatchBtn();
    }

    // 更新批量删除按钮状态
    updateUserBatchBtn() {
        const checked = document.querySelectorAll('.user-checkbox:checked');
        const btn = document.getElementById('batch-delete-users-btn');
        const countSpan = document.getElementById('user-selected-count');

        if (btn && countSpan) {
            if (checked.length > 0) {
                btn.style.display = 'inline-flex';
                countSpan.textContent = checked.length;
            } else {
                btn.style.display = 'none';
            }
        }

        // 更新全选框状态（如果手动取消了某个子项，全选框也应取消）
        const selectAll = document.getElementById('select-all-users');
        if (selectAll) {
            const allCheckboxes = document.querySelectorAll('.user-checkbox');
            if (allCheckboxes.length > 0) {
                selectAll.checked = checked.length === allCheckboxes.length;
            } else {
                selectAll.checked = false;
            }
        }
    }
    renderUsers() {
        const container = document.getElementById('users-list');
        if (!this.users.length) {
            container.innerHTML = `
                <div class="glass" style="padding: 3rem; text-align: center; width: 100%;">
                    <p style="color: var(--text-secondary);">暂无用户，点击上方按钮添加用户</p>
                </div>
            `;
            return;
        }

        container.innerHTML = this.users.map((user, index) => `
            <div class="user-row glass">
                <div class="col-checkbox">
                    <input type="checkbox" class="user-checkbox" data-index="${index}" onchange="app.updateUserBatchBtn()">
                </div>
                <div class="col-name">
                    <div class="user-avatar" style="background-color: ${stringToColor(user.name)}">
                        <span>${this.escapeHtml(user.name.charAt(0).toUpperCase())}</span>
                    </div>
                    <span class="user-name-text">${this.escapeHtml(user.name)}</span>
                    <button class="btn-icon" onclick="app.showRenameUserModal(${index})" title="重命名用户" style="margin-left: 8px;">
                        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2">
                            <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/>
                            <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>
                        </svg>
                    </button>
                </div>
                <div class="col-password">
                    <span class="password-text" id="pwd-text-${index}">******</span>
                    <button class="btn-icon" onclick="app.togglePasswordVisibility(${index})" title="显示/隐藏">
                        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
                            <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/>
                            <circle cx="12" cy="12" r="3"/>
                        </svg>
                    </button>
                    <button class="btn-icon" onclick="app.showEditPasswordModal(${index})" title="修改密码">
                        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
                            <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/>
                            <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>
                        </svg>
                    </button>
                </div>
                <div class="col-status">
                    <span class="status-badge active">活跃</span>
                </div>
                <div class="col-actions">
                    <button class="btn-delete" onclick="app.deleteUser(${index})" title="删除用户">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                            <polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>
                        </svg>
                    </button>
                </div>
            </div>
        `).join('');

        // 重置全选状态
        const selectAll = document.getElementById('select-all-users');
        if (selectAll) selectAll.checked = false;
        this.updateUserBatchBtn();
    }

    filterUsers() {
        const query = document.getElementById('user-search-input').value.toLowerCase().trim();
        const rows = document.querySelectorAll('#users-list .user-row');

        rows.forEach(row => {
            const userName = row.querySelector('.col-name').textContent.toLowerCase();
            if (userName.includes(query)) {
                row.style.display = '';
            } else {
                row.style.display = 'none';
            }
        });
    }

    showAddUserModal() {
        const modal = document.getElementById('modal');
        const modalTitle = document.getElementById('modal-title');
        const modalBody = document.getElementById('modal-body');

        modalTitle.textContent = '添加用户';
        modalBody.innerHTML = `
            <form id="add-user-form">
                <div class="form-group">
                    <label>用户名</label>
                    <input type="text" name="name" class="form-input" required />
                </div>
                <div class="form-group">
                    <label>密码</label>
                    <input type="password" name="password" class="form-input" required />
                </div>
                <div class="form-actions">
                    <button type="submit" class="btn-primary">添加</button>
                    <button type="button" class="btn-secondary" onclick="app.closeModal()">取消</button>
                </div>
            </form>
        `;

        modal.classList.remove('hidden');

        document.getElementById('add-user-form').addEventListener('submit', async (e) => {
            e.preventDefault();
            const formData = new FormData(e.target);
            const data = Object.fromEntries(formData);

            try {
                await this.request('/api/users', {
                    method: 'POST',
                    body: JSON.stringify(data)
                });
                this.closeModal();
                this.loadUsers();
                this.loadDashboard();
            } catch (err) {
                showError('添加用户失败: ' + err.message);
            }
        });
    }

    // 切换密码显示/隐藏
    // 安全收紧：用户列表接口默认不再返回明文密码，首次点「显示」时会带
    // `x-reveal-secrets: 1` 再向服务端请求一次，明文仅在管理员主动索要时取回。
    async togglePasswordVisibility(index) {
        const user = this.users[index];
        if (!user) return;

        const el = document.getElementById(`pwd-text-${index}`);
        if (!el) return;

        // 当前已是明文 -> 收起
        if (el.dataset.revealed === '1') {
            el.textContent = '******';
            el.dataset.revealed = '0';
            return;
        }

        // 本地尚无明文：显式向服务端索要一次
        if (!user.password) {
            if (user.hasPassword === false) {
                el.textContent = '（无密码）';
                el.dataset.revealed = '1';
                return;
            }
            try {
                const users = await this.request('/api/users', {
                    headers: {
                        'Content-Type': 'application/json',
                        'X-Frontend-Auth': this.password,
                        'x-reveal-secrets': '1'
                    }
                });
                const fresh = Array.isArray(users) ? users.find(u => u.name === user.name) : null;
                if (!fresh || !fresh.password) {
                    showError('未能读取该用户密码');
                    return;
                }
                user.password = fresh.password;
                this.users[index] = user;
            } catch (err) {
                showError('读取密码失败: ' + err.message);
                return;
            }
        }

        el.textContent = user.password;
        el.dataset.revealed = '1';
    }

    // 显示修改密码模态框
    showEditPasswordModal(index) {
        const user = this.users[index];
        if (!user) return;

        this.editingUser = user.name; // 保存当前正在编辑的用户名
        document.getElementById('edit-password-input').value = '';
        document.getElementById('edit-password-modal').classList.remove('hidden');
    }

    // 保存新密码
    async saveNewPassword() {
        const newPassword = document.getElementById('edit-password-input').value;
        if (!newPassword) {
            showInfo('请填写新密码');
            return;
        }

        try {
            await this.request('/api/users', {
                method: 'PUT',
                body: JSON.stringify({
                    name: this.editingUser,
                    password: newPassword
                })
            });

            document.getElementById('edit-password-modal').classList.add('hidden');
            this.loadUsers();
            showSuccess('密码修改成功');
        } catch (err) {
            showError('修改失败: ' + err.message);
        }
    }

    async deleteUser(index) {
        const user = this.users[index];
        if (!user) return;
        const username = user.name;

        // 显示自定义确认对话框
        const deleteData = await this.showDeleteUserDialog(username);
        if (deleteData === null) return; // 用户取消

        try {
            await this.request('/api/users', {
                method: 'DELETE',
                body: JSON.stringify({ name: username, deleteData })
            });
            this.loadUsers();
            this.loadDashboard();
        } catch (err) {
            showError('删除用户失败: ' + err.message);
        }
    }

    // 显示删除用户确认对话框
    async showDeleteUserDialog(username) {
        return new Promise((resolve) => {
            const modal = document.getElementById('modal');
            const modalTitle = document.getElementById('modal-title');
            const modalBody = document.getElementById('modal-body');

            modalTitle.textContent = '删除用户确认';
            modalBody.innerHTML = `
                <div style="padding: 1rem 0;">
                    <p style="margin-bottom: 1rem; font-size: 1rem;">确定要删除用户 <strong>"${this.escapeHtml(username)}"</strong> 吗？</p>
                    <div class="form-group" style="margin-top: 1.5rem;">
                        <label class="checkbox-label" style="display: flex; align-items: center; cursor: pointer;">
                            <input type="checkbox" id="delete-user-data-checkbox" style="margin-right: 0.5rem;">
                            <span>同时删除用户数据文件夹</span>
                        </label>
                        <small style="color: var(--text-secondary); display: block; margin-top: 0.5rem; margin-left: 1.5rem;">
                            ⚠️ 勾选后将永久删除该用户的所有数据（歌单、收藏等），不可恢复！
                        </small>
                    </div>
                </div>
                <div class="form-actions" style="margin-top: 1.5rem;">
                    <button type="button" class="btn-primary" id="confirm-delete-user">确认删除</button>
                    <button type="button" class="btn-secondary" id="cancel-delete-user">取消</button>
                </div>
            `;

            modal.classList.remove('hidden');

            document.getElementById('confirm-delete-user').addEventListener('click', () => {
                const deleteData = document.getElementById('delete-user-data-checkbox').checked;
                modal.classList.add('hidden');
                resolve(deleteData);
            });

            document.getElementById('cancel-delete-user').addEventListener('click', () => {
                modal.classList.add('hidden');
                resolve(null);
            });
        });
    }

    // 设置用户配置确定按钮禁用状态
    setUserConfigConfirmBtnState(enabled) {
        const btn = document.getElementById('save-rename-user-btn');
        if (btn) {
            btn.disabled = !enabled;
            btn.style.opacity = enabled ? '1' : '0.5';
            btn.style.cursor = enabled ? 'pointer' : 'not-allowed';
        }
    }

    validateUserCustomDirState() {
        const toggle = document.getElementById('user-custom-dir-enable-toggle');
        const input = document.getElementById('user-custom-dir-input');
        if (toggle && toggle.checked) {
            // 如果开启了自定义目录，初始判断需包含有效的验证
            if (!input || !input.value.trim()) {
                this.setUserConfigConfirmBtnState(false);
                const statusEl = document.getElementById('user-custom-dir-status');
                if (statusEl) {
                    statusEl.textContent = '请输入自定义歌曲目录地址';
                    statusEl.style.color = '#ef4444';
                }
            } else {
                // 如果已有固定目录，建议先检测或设为需要检测
                this.setUserConfigConfirmBtnState(false);
                const statusEl = document.getElementById('user-custom-dir-status');
                if (statusEl) {
                    statusEl.textContent = '请点击右侧「检测」按钮进行可用性验证';
                    statusEl.style.color = 'var(--text-secondary, #94a3b8)';
                }
            }
        } else {
            this.setUserConfigConfirmBtnState(true);
            const statusEl = document.getElementById('user-custom-dir-status');
            if (statusEl) statusEl.textContent = '';
        }
    }

    async testUserCustomDir() {
        const dirInput = document.getElementById('user-custom-dir-input');
        const statusEl = document.getElementById('user-custom-dir-status');
        const dirPath = dirInput ? dirInput.value.trim() : '';

        if (!dirPath) {
            if (statusEl) {
                statusEl.textContent = '请输入自定义歌曲目录地址';
                statusEl.style.color = '#ef4444';
            }
            this.setUserConfigConfirmBtnState(false);
            return;
        }

        if (statusEl) {
            statusEl.textContent = '正在检测目录可用性...';
            statusEl.style.color = '#38bdf8';
        }

        try {
            const res = await this.request('/api/utils/check-dir', {
                method: 'POST',
                body: JSON.stringify({ dirPath })
            });

            if (res && res.success) {
                if (statusEl) {
                    statusEl.textContent = `✓ 目录可用 (${res.path || dirPath})`;
                    statusEl.style.color = '#10b981';
                }
                this.setUserConfigConfirmBtnState(true);
            } else {
                if (statusEl) {
                    statusEl.textContent = `✕ ${res?.message || '目录不可用'}`;
                    statusEl.style.color = '#ef4444';
                }
                this.setUserConfigConfirmBtnState(false);
            }
        } catch (err) {
            if (statusEl) {
                statusEl.textContent = `✕ 检测失败: ${err.message}`;
                statusEl.style.color = '#ef4444';
            }
            this.setUserConfigConfirmBtnState(false);
        }
    }

    // 显示用户配置模态框
    showRenameUserModal(index) {
        const user = this.users[index];
        if (!user) return;

        this.editingUser = user.name;
        document.getElementById('rename-user-input').value = user.name;

        const toggle = document.getElementById('user-custom-dir-enable-toggle');
        const container = document.getElementById('user-custom-dir-container');
        const dirInput = document.getElementById('user-custom-dir-input');
        const operateToggle = document.getElementById('user-custom-dir-operate-toggle');
        const writeToggle = document.getElementById('user-custom-dir-write-toggle');
        const statusEl = document.getElementById('user-custom-dir-status');
        const autoDownloadToggle = document.getElementById('user-auto-download-toggle');

        if (toggle) toggle.checked = user.enableCustomMusicDir === true;
        if (dirInput) dirInput.value = user.customMusicDir || '';
        if (operateToggle) operateToggle.checked = user.allowOperateCustomMusicDir === true;
        if (writeToggle) writeToggle.checked = user.allowWriteCustomMusicDir === true;
        if (autoDownloadToggle) autoDownloadToggle.checked = user.enableAutoDownload === true;
        if (statusEl) statusEl.textContent = '';

        if (user.enableCustomMusicDir) {
            container?.classList.remove('hidden');
            // 已保存的正常状态默认允许提交，若修改过则需要重新检测
            this.setUserConfigConfirmBtnState(true);
        } else {
            container?.classList.add('hidden');
            this.setUserConfigConfirmBtnState(true);
        }

        document.getElementById('rename-user-modal').classList.remove('hidden');
    }

    // 保存用户配置
    async saveRenameUser() {
        const newName = document.getElementById('rename-user-input').value.trim();
        const enableCustomDir = document.getElementById('user-custom-dir-enable-toggle')?.checked || false;
        const customDir = document.getElementById('user-custom-dir-input')?.value.trim() || '';
        const allowOperateCustomDir = document.getElementById('user-custom-dir-operate-toggle')?.checked || false;
        const allowWriteCustomDir = document.getElementById('user-custom-dir-write-toggle')?.checked || false;
        const enableAutoDownload = document.getElementById('user-auto-download-toggle')?.checked || false;

        if (!newName) {
            showInfo('请填写用户名');
            return;
        }

        try {
            const bodyData = {
                name: this.editingUser,
                enableCustomMusicDir: enableCustomDir,
                customMusicDir: customDir,
                allowOperateCustomMusicDir: allowOperateCustomDir,
                allowWriteCustomMusicDir: allowWriteCustomDir,
                enableAutoDownload: enableAutoDownload,
            };
            if (newName !== this.editingUser) {
                bodyData.newName = newName;
            }

            await this.request('/api/users', {
                method: 'PUT',
                body: JSON.stringify(bodyData)
            });

            document.getElementById('rename-user-modal').classList.add('hidden');
            this.loadUsers();
            this.loadDashboard();
            showSuccess(newName !== this.editingUser ? '用户配置及名称修改成功' : '用户配置更新成功');
        } catch (err) {
            showError('保存失败: ' + err.message);
        }
    }

    currentUserData = null;
    currentPlaylistView = null;
    currentAlbumView = null;
    currentDataTab = 'all';

    getSourceLabel(source) {
        const map = {
            'tx': 'QQ音乐',
            'wy': '网易云',
            'kw': '酷我',
            'kg': '酷狗',
            'mg': '咪咕',
            'bili': 'B站',
            'soda': '汽水',
            'local': '本地'
        };
        return map[source] || source || '';
    }

    async loadUserData() {
        const username = document.getElementById('data-user-select')?.value;
        const statsContainer = document.getElementById('data-stats');
        const contentContainer = document.getElementById('data-content');

        if (!username) {
            this.renderUserSelectionGrid('data');
            return;
        }

        // 添加加载状态
        statsContainer.classList.add('content-loading');
        contentContainer.classList.add('content-loading');

        try {
            const data = await this.request(`/api/data?user=${encodeURIComponent(username)}`);
            this.currentUserData = { username, data };

            // 统计数据
            let totalSongs = 0;
            const defaultCount = data.defaultList?.length || 0;
            const loveCount = data.loveList?.length || 0;
            const userListCount = data.userList?.length || 0;
            const albumsCount = data.albums?.length || 0;
            const artistsCount = data.artists?.length || 0;

            data.userList?.forEach(list => {
                totalSongs += list.list?.length || 0;
            });
            totalSongs += defaultCount + loveCount;

            document.getElementById('data-stats').innerHTML = `
                <div class="data-stat-card clickable" onclick="app.viewAllSongs()" title="点击查看全部歌曲">
                    <div class="stat-card-header">
                        <h4>总歌曲数</h4>
                        <span class="stat-card-icon">🎵</span>
                    </div>
                    <div class="value">${totalSongs}</div>
                </div>
                <div class="data-stat-card clickable" onclick="app.viewSystemList('default')" title="点击查看试听列表">
                    <div class="stat-card-header">
                        <h4>试听列表</h4>
                        <span class="stat-card-icon">🎧</span>
                    </div>
                    <div class="value">${defaultCount}</div>
                </div>
                <div class="data-stat-card clickable" onclick="app.viewSystemList('love')" title="点击查看我的收藏歌曲">
                    <div class="stat-card-header">
                        <h4>我的收藏</h4>
                        <span class="stat-card-icon">❤️</span>
                    </div>
                    <div class="value">${loveCount}</div>
                </div>
                <div class="data-stat-card clickable ${this.currentDataTab === 'playlists' ? 'active-tab' : ''}" onclick="app.setDataTab('playlists')" title="点击查看播放列表">
                    <div class="stat-card-header">
                        <h4>播放列表</h4>
                        <span class="stat-card-icon">📑</span>
                    </div>
                    <div class="value">${userListCount}</div>
                </div>
                <div class="data-stat-card clickable ${this.currentDataTab === 'albums' ? 'active-tab' : ''}" onclick="app.setDataTab('albums')" title="点击查看收藏专辑">
                    <div class="stat-card-header">
                        <h4>收藏专辑</h4>
                        <span class="stat-card-icon">💿</span>
                    </div>
                    <div class="value">${albumsCount}</div>
                </div>
                <div class="data-stat-card clickable ${this.currentDataTab === 'artists' ? 'active-tab' : ''}" onclick="app.setDataTab('artists')" title="点击查看收藏歌手">
                    <div class="stat-card-header">
                        <h4>收藏歌手</h4>
                        <span class="stat-card-icon">🎤</span>
                    </div>
                    <div class="value">${artistsCount}</div>
                </div>
            `;

            // 更新 Tabs 徽章与显示状态
            const tabsContainer = document.getElementById('data-tabs-container');
            if (tabsContainer) {
                tabsContainer.classList.remove('hidden');
                const pCount = document.getElementById('tab-count-playlists');
                const aCount = document.getElementById('tab-count-albums');
                const arCount = document.getElementById('tab-count-artists');
                if (pCount) pCount.textContent = userListCount;
                if (aCount) aCount.textContent = albumsCount;
                if (arCount) arCount.textContent = artistsCount;
            }

            this.renderCurrentDataTab();

            // 移除加载状态并添加淡入动画
            statsContainer.classList.remove('content-loading');
            contentContainer.classList.remove('content-loading');
            statsContainer.classList.add('fade-in');
            contentContainer.classList.add('fade-in');

            // 动画完成后移除类，以便下次触发
            setTimeout(() => {
                statsContainer.classList.remove('fade-in');
                contentContainer.classList.remove('fade-in');
            }, 400);

        } catch (err) {
            contentContainer.innerHTML = '<p style="color: var(--accent-error); padding: 2rem; text-align: center;">加载数据失败</p>';
        } finally {
            applyMarqueeChecks();
        }
    }

    setDataTab(tab) {
        this.currentDataTab = tab;
        this.currentPlaylistView = null;
        this.currentAlbumView = null;

        // 更新 tabs 导航按钮高亮
        document.querySelectorAll('.data-tab-btn').forEach(btn => {
            btn.classList.toggle('active', btn.dataset.tab === tab);
        });

        // 更新顶部卡片的高亮
        document.querySelectorAll('.data-stat-card').forEach(card => card.classList.remove('active-tab'));

        const tabsContainer = document.getElementById('data-tabs-container');
        if (tabsContainer) tabsContainer.classList.remove('hidden');

        this.renderCurrentDataTab();
    }

    renderPlaylists() {
        this.renderCurrentDataTab();
    }

    renderCurrentDataTab() {
        const data = this.currentUserData?.data;
        const contentContainer = document.getElementById('data-content');
        if (!data || !contentContainer) return;

        this.currentPlaylistView = null;
        this.currentAlbumView = null;

        const tabsContainer = document.getElementById('data-tabs-container');
        if (tabsContainer) tabsContainer.classList.remove('hidden');

        let html = '';
        const tab = this.currentDataTab || 'all';

        if (tab === 'all' || tab === 'playlists') {
            html += this.getPlaylistsSectionHtml(data.userList || [], tab === 'all');
        }

        if (tab === 'all' || tab === 'albums') {
            html += this.getAlbumsSectionHtml(data.albums || [], tab === 'all' && tab !== 'albums');
        }

        if (tab === 'all' || tab === 'artists') {
            html += this.getArtistsSectionHtml(data.artists || [], tab === 'all');
        }

        contentContainer.innerHTML = html;
        applyMarqueeChecks();
    }

    getPlaylistsSectionHtml(userList, isAllTab) {
        const count = userList.length;
        let html = `
            <div class="data-section-header">
                <div class="section-header-title">
                    <div class="section-icon-box" style="background: linear-gradient(135deg, #3b82f6, #6366f1);">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                            <path d="M9 18V5l12-2v13"/>
                            <circle cx="6" cy="18" r="3"/>
                            <circle cx="18" cy="16" r="3"/>
                        </svg>
                    </div>
                    <div class="section-title-group">
                        <h3>播放列表</h3>
                        <span class="section-subtitle">共 ${count} 个自定义歌单</span>
                    </div>
                </div>
                <div class="section-header-actions">
                    <span class="section-badge">${count} 歌单</span>
                </div>
            </div>
        `;

        if (count > 0) {
            html += '<div class="playlists-grid">';
            userList.forEach((list, index) => {
                const songCount = list.list?.length || 0;
                html += `
                    <div class="playlist-card glass">
                        <div class="playlist-card-header">
                            <div class="playlist-info">
                                <div class="playlist-name" title="${this.escapeHtml(list.name)}">${this.escapeHtml(list.name)}</div>
                                <div class="playlist-meta">
                                    <span class="playlist-id">ID: ${list.id}</span>
                                    <span class="playlist-count">${songCount} 首</span>
                                </div>
                            </div>
                        </div>
                        <div class="playlist-card-actions">
                            <button class="btn-view" onclick="app.viewPlaylistDetails(${index})">
                                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                                    <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/>
                                    <circle cx="12" cy="12" r="3"/>
                                </svg>
                                查看详情
                            </button>
                            <button class="btn-delete-playlist" onclick="app.deletePlaylist(${index})">
                                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                                    <polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>
                                </svg>
                                删除歌单
                            </button>
                        </div>
                    </div>
                `;
            });
            html += '</div>';
        } else {
            html += '<p style="color: var(--text-secondary); padding: 1.5rem; text-align: center;">暂无自定义列表</p>';
        }

        return html;
    }

    getAlbumsSectionHtml(albums, withMarginTop) {
        const count = albums.length;
        let html = `
            <div class="data-section-header ${withMarginTop ? 'with-margin-top' : ''}">
                <div class="section-header-title">
                    <div class="section-icon-box" style="background: linear-gradient(135deg, #ec4899, #8b5cf6);">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                            <circle cx="12" cy="12" r="10"/>
                            <circle cx="12" cy="12" r="3"/>
                        </svg>
                    </div>
                    <div class="section-title-group">
                        <h3>收藏专辑</h3>
                        <span class="section-subtitle">共 ${count} 张已收藏的音乐专辑</span>
                    </div>
                </div>
                <div class="section-header-actions">
                    <span class="section-badge">${count} 专辑</span>
                </div>
            </div>
        `;

        if (count > 0) {
            html += '<div class="albums-grid">';
            albums.forEach((album, index) => {
                const songCount = album.list?.length || 0;
                const picUrl = album.picUrl || album.meta?.picUrl || album.list?.[0]?.img || '';
                const artist = album.artistName || album.singer || album.list?.[0]?.singer || '未知歌手';
                const sourceLabel = this.getSourceLabel(album.source);
                const sourceClass = album.source ? `source-${album.source}` : '';

                html += `
                    <div class="album-card glass" onclick="app.viewAlbumDetails(${index})" title="点击查看专辑曲目">
                        <div class="album-cover-box">
                            ${picUrl ? `<img src="${this.escapeHtml(picUrl)}" alt="${this.escapeHtml(album.name)}" class="album-cover-img" loading="lazy" referrerpolicy="no-referrer" onerror="this.style.display='none'; this.nextElementSibling.style.display='flex';">` : ''}
                            <div class="album-cover-fallback" style="display: ${picUrl ? 'none' : 'flex'};">
                                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
                                    <circle cx="12" cy="12" r="10"/>
                                    <circle cx="12" cy="12" r="3"/>
                                </svg>
                            </div>
                            <div class="album-card-overlay">
                                <div class="album-play-icon">
                                    <svg viewBox="0 0 24 24" fill="currentColor">
                                        <polygon points="5 3 19 12 5 21 5 3"/>
                                    </svg>
                                </div>
                                <span class="album-hover-text">查看曲目</span>
                            </div>
                            ${sourceLabel ? `<span class="card-source-badge ${sourceClass}">${sourceLabel}</span>` : ''}
                            <span class="card-count-badge">${songCount} 首</span>
                        </div>
                        <div class="album-meta-info">
                            <div class="album-title" title="${this.escapeHtml(album.name)}">${this.escapeHtml(album.name)}</div>
                            <div class="album-artist" title="${this.escapeHtml(artist)}">
                                <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2">
                                    <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/>
                                    <circle cx="12" cy="7" r="4"/>
                                </svg>
                                <span>${this.escapeHtml(artist)}</span>
                            </div>
                        </div>
                    </div>
                `;
            });
            html += '</div>';
        } else {
            html += '<p style="color: var(--text-secondary); padding: 1.5rem; text-align: center;">暂无收藏专辑</p>';
        }

        return html;
    }

    getArtistsSectionHtml(artists, withMarginTop) {
        const count = artists.length;
        let html = `
            <div class="data-section-header ${withMarginTop ? 'with-margin-top' : ''}">
                <div class="section-header-title">
                    <div class="section-icon-box" style="background: linear-gradient(135deg, #10b981, #06b6d4);">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                            <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/>
                            <circle cx="12" cy="7" r="4"/>
                        </svg>
                    </div>
                    <div class="section-title-group">
                        <h3>收藏歌手</h3>
                        <span class="section-subtitle">共 ${count} 位已关注的歌手/艺人</span>
                    </div>
                </div>
                <div class="section-header-actions">
                    <span class="section-badge">${count} 歌手</span>
                </div>
            </div>
        `;

        if (count > 0) {
            html += '<div class="artists-grid">';
            artists.forEach((artist) => {
                const picUrl = artist.picUrl || '';
                const sourceLabel = this.getSourceLabel(artist.source);
                const sourceClass = artist.source ? `source-${artist.source}` : '';

                html += `
                    <div class="artist-card glass">
                        <div class="artist-avatar-box">
                            ${picUrl ? `<img src="${this.escapeHtml(picUrl)}" alt="${this.escapeHtml(artist.name)}" class="artist-avatar-img" loading="lazy" referrerpolicy="no-referrer" onerror="this.style.display='none'; this.nextElementSibling.style.display='flex';">` : ''}
                            <div class="artist-avatar-fallback" style="display: ${picUrl ? 'none' : 'flex'};">
                                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
                                    <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/>
                                    <circle cx="12" cy="7" r="4"/>
                                </svg>
                            </div>
                            ${sourceLabel ? `<span class="artist-source-badge ${sourceClass}">${sourceLabel}</span>` : ''}
                        </div>
                        <div class="artist-meta-info">
                            <div class="artist-name" title="${this.escapeHtml(artist.name)}">${this.escapeHtml(artist.name)}</div>
                            <div class="artist-sub">${artist.id ? `ID: ${this.escapeHtml(artist.id)}` : (sourceLabel || '关注歌手')}</div>
                        </div>
                    </div>
                `;
            });
            html += '</div>';
        } else {
            html += '<p style="color: var(--text-secondary); padding: 1.5rem; text-align: center;">暂无收藏歌手</p>';
        }

        return html;
    }

    viewAlbumDetails(index) {
        const album = this.currentUserData?.data?.albums?.[index];
        if (!album) return;

        this.currentAlbumView = index;
        const tabsContainer = document.getElementById('data-tabs-container');
        if (tabsContainer) tabsContainer.classList.add('hidden');

        const picUrl = album.picUrl || album.meta?.picUrl || album.list?.[0]?.img || '';
        const artist = album.artistName || album.singer || album.list?.[0]?.singer || '未知歌手';
        const sourceLabel = this.getSourceLabel(album.source);
        const sourceClass = album.source ? `source-${album.source}` : '';
        const songCount = album.list?.length || 0;

        let content = `
            <div class="playlist-detail-header">
                <button onclick="app.renderCurrentDataTab()" class="btn-back">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                        <line x1="19" y1="12" x2="5" y2="12"/><polyline points="12 19 5 12 12 5"/>
                    </svg>
                    返回列表
                </button>
            </div>
            <div class="album-detail-header-card">
                ${picUrl ? `<img src="${this.escapeHtml(picUrl)}" class="album-detail-cover" referrerpolicy="no-referrer" onerror="this.style.display='none'">` : ''}
                <div class="album-detail-info">
                    <h2 class="album-detail-title">${this.escapeHtml(album.name)}</h2>
                    <div class="album-detail-meta">
                        <span>歌手: <strong>${this.escapeHtml(artist)}</strong></span>
                        <span>·</span>
                        <span>${songCount} 首歌曲</span>
                        ${sourceLabel ? `<span>·</span><span class="card-source-badge ${sourceClass}" style="position:static;display:inline-block;">${sourceLabel}</span>` : ''}
                        ${album.id ? `<span>·</span><span style="font-family:monospace;font-size:0.8rem;opacity:0.7;">ID: ${album.id}</span>` : ''}
                    </div>
                </div>
            </div>
        `;

        if (album.list && album.list.length) {
            content += `
                <div class="search-sort-bar">
                    <div class="search-box">
                        <input type="text" id="song-search" placeholder="搜索专辑歌曲..." oninput="app.filterSongs()">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                            <circle cx="11" cy="11" r="8"/><path d="m21 21-4.35-4.35"/>
                        </svg>
                    </div>
                    <select id="song-sort" onchange="app.sortSongs()" class="sort-select">
                        <option value="">默认排序</option>
                        <option value="name-asc">歌曲名 ↑</option>
                        <option value="name-desc">歌曲名 ↓</option>
                        <option value="artist-asc">歌手 ↑</option>
                        <option value="artist-desc">歌手 ↓</option>
                    </select>
                </div>
            `;
            content += '<div class="songs-table">';
            content += `
                <div class="songs-table-header">
                    <div class="song-col-index">#</div>
                    <div class="song-col-name">歌曲</div>
                    <div class="song-col-artist">歌手</div>
                    <div class="song-col-actions" style="text-align:right;">时长</div>
                </div>
            `;

            album.list.forEach((song, songIndex) => {
                content += `
                    <div class="song-row">
                        <div class="song-col-index">${songIndex + 1}</div>
                        ${this.renderSongNameCell(song, picUrl)}
                        <div class="song-col-artist">${this.escapeHtml(song.singer || artist || '未知歌手')}</div>
                        <div class="song-col-actions" style="text-align:right; font-size:0.85rem; color:var(--text-secondary); font-family:monospace;">
                            ${this.escapeHtml(song.interval || '--:--')}
                        </div>
                    </div>
                `;
            });

            content += '</div>';
        } else {
            content += '<p style="color: var(--text-secondary); padding: 2rem; text-align: center;">此专辑暂无曲目</p>';
        }

        document.getElementById('data-content').innerHTML = content;
        applyMarqueeChecks();
    }

    viewPlaylistDetails(index) {
        const playlist = this.currentUserData?.data?.userList?.[index];
        if (!playlist) return;

        this.currentPlaylistView = index;
        const tabsContainer = document.getElementById('data-tabs-container');
        if (tabsContainer) tabsContainer.classList.add('hidden');

        let content = `
            <div class="playlist-detail-header">
                <button onclick="app.renderCurrentDataTab()" class="btn-back">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                        <line x1="19" y1="12" x2="5" y2="12"/><polyline points="12 19 5 12 12 5"/>
                    </svg>
                    返回列表
                </button>
                <div class="playlist-title-row">
                    <h3 id="playlist-name-${index}">${this.escapeHtml(playlist.name)}</h3>
                    <button onclick="app.editPlaylistName(${index})" class="btn-edit-name" title="编辑名称">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                            <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/>
                            <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>
                        </svg>
                    </button>
                </div>
                <div class="playlist-detail-meta">
                    <span>ID: ${playlist.id}</span>
                    <span>${playlist.list?.length || 0} 首歌曲</span>
                </div>
            </div>
        `;

        if (playlist.list && playlist.list.length) {
            content += `
                <div class="search-sort-bar">
                    <div class="search-box">
                        <input type="text" id="song-search" placeholder="搜索歌曲、歌手..." oninput="app.filterSongs()">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                            <circle cx="11" cy="11" r="8"/><path d="m21 21-4.35-4.35"/>
                        </svg>
                    </div>
                    <select id="song-sort" onchange="app.sortSongs()" class="sort-select">
                        <option value="">默认排序</option>
                        <option value="name-asc">歌曲名 ↑</option>
                        <option value="name-desc">歌曲名 ↓</option>
                        <option value="artist-asc">歌手 ↑</option>
                        <option value="artist-desc">歌手 ↓</option>
                    </select>
                </div>
                <div class="batch-actions">
                    <div class="batch-select-btns">
                        <button onclick="app.selectAllSongs()" class="btn-batch">全选</button>
                        <button onclick="app.invertSelection()" class="btn-batch">反选</button>
                        <button onclick="app.clearSelection()" class="btn-batch">清空</button>
                    </div>
                    <button onclick="app.batchDeleteSongs()" class="btn-batch-delete" id="batch-delete-btn" disabled>
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                            <polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>
                        </svg>
                        批量删除 (<span id="selected-count">0</span>)
                    </button>
                </div>
            `;
            content += '<div class="songs-table">';
            content += `
                <div class="songs-table-header with-checkbox">
                    <div class="song-col-checkbox">
                        <input type="checkbox" id="select-all-checkbox" onchange="app.toggleAllSongs(this.checked)">
                    </div>
                    <div class="song-col-index">#</div>
                    <div class="song-col-name">歌曲</div>
                    <div class="song-col-artist">歌手</div>
                    <div class="song-col-actions">操作</div>
                </div>
            `;

            playlist.list.forEach((song, songIndex) => {
                content += `
                    <div class="song-row with-checkbox">
                        <div class="song-col-checkbox">
                            <input type="checkbox" class="song-checkbox" data-index="${songIndex}" onchange="app.updateBatchDeleteBtn()">
                        </div>
                        <div class="song-col-index">${songIndex + 1}</div>
                        ${this.renderSongNameCell(song)}
                        <div class="song-col-artist">${this.escapeHtml(song.singer || '未知歌手')}</div>
                        <div class="song-col-actions">
                            <button class="btn-delete-song" onclick="app.deleteSong(${index}, ${songIndex})" title="删除歌曲">
                                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                                    <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
                                </svg>
                            </button>
                        </div>
                    </div>
                `;
            });

            content += '</div>';
        } else {
            content += '<p style="color: var(--text-secondary); padding: 2rem; text-align: center;">此歌单暂无歌曲</p>';
        }

        document.getElementById('data-content').innerHTML = content;
    }

    async deletePlaylist(index) {
        const playlist = this.currentUserData?.data?.userList?.[index];
        if (!playlist) return;

        if (!(await showSelect('删除歌单', `确定要删除歌单 "${playlist.name}" 吗？\n此操作将删除歌单及其中的所有歌曲！`, { danger: true }))) return;

        try {
            await this.request('/api/data/delete-playlist', {
                method: 'POST',
                body: JSON.stringify({
                    username: this.currentUserData.username,
                    playlistId: playlist.id
                })
            });

            showSuccess('删除成功！');
            this.loadUserData();
        } catch (err) {
            showError('删除失败: ' + err.message);
        }
    }

    async deleteSong(playlistIndexOrType, songIndex) {
        let playlist, song, playlistId, isSystemList = false;

        // 检查是否是系统列表
        if (typeof playlistIndexOrType === 'string') {
            isSystemList = true;
            const listType = playlistIndexOrType;
            const listMap = {
                'default': { list: this.currentUserData?.data?.defaultList, name: '试听列表', id: 'default' },
                'love': { list: this.currentUserData?.data?.loveList, name: '我的收藏', id: 'love' }
            };
            playlist = listMap[listType];
            song = playlist?.list?.[songIndex];
            playlistId = playlist?.id;
        } else {
            playlist = this.currentUserData?.data?.userList?.[playlistIndexOrType];
            song = playlist?.list?.[songIndex];
            playlistId = playlist?.id;
        }

        if (!song) return;

        if (!(await showSelect('删除歌曲', `确定要从 "${playlist.name}" 中删除歌曲 "${song.name}" 吗？`, { danger: true }))) return;

        try {
            await this.request('/api/data/delete-song', {
                method: 'POST',
                body: JSON.stringify({
                    username: this.currentUserData.username,
                    playlistId: playlistId,
                    songIndex: songIndex
                })
            });

            showSuccess('删除成功！');
            // 重新加载并显示当前列表
            await this.loadUserData();
            if (isSystemList) {
                this.viewSystemList(playlistIndexOrType);
            } else {
                this.viewPlaylistDetails(playlistIndexOrType);
            }
        } catch (err) {
            showError('删除失败: ' + err.message);
        }
    }

    viewSystemList(listType) {
        const data = this.currentUserData?.data;
        if (!data) return;

        const listMap = {
            'default': { list: data.defaultList, name: '试听列表', id: 'default' },
            'love': { list: data.loveList, name: '我的收藏', id: 'love' }
        };

        const systemList = listMap[listType];
        if (!systemList) return;

        this.currentPlaylistView = listType; // 存储当前查看的系统列表类型
        const tabsContainer = document.getElementById('data-tabs-container');
        if (tabsContainer) tabsContainer.classList.add('hidden');

        let content = `
            <div class="playlist-detail-header">
                <button onclick="app.renderCurrentDataTab()" class="btn-back">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                        <line x1="19" y1="12" x2="5" y2="12"/><polyline points="12 19 5 12 12 5"/>
                    </svg>
                    返回列表
                </button>
                <h3>${systemList.name}</h3>
                <div class="playlist-detail-meta">
                    <span>系统列表</span>
                    <span>${systemList.list?.length || 0} 首歌曲</span>
                </div>
            </div>
        `;

        if (systemList.list && systemList.list.length) {
            content += '<div class="songs-table">';
            content += `
                <div class="songs-table-header">
                    <div class="song-col-index">#</div>
                    <div class="song-col-name">歌曲</div>
                    <div class="song-col-artist">歌手</div>
                    <div class="song-col-source">来源</div>
                    <div class="song-col-actions">操作</div>
                </div>
            `;

            systemList.list.forEach((song, songIndex) => {
                content += `
                    <div class="song-row">
                        <div class="song-col-index">${songIndex + 1}</div>
                        ${this.renderSongNameCell(song)}
                        <div class="song-col-artist">${this.escapeHtml(song.singer || '未知歌手')}</div>
                        <div class="song-col-actions">
                            <button class="btn-delete-song" onclick="app.deleteSong('${listType}', ${songIndex})" title="删除歌曲">
                                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                                    <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
                                </svg>
                            </button>
                        </div>
                    </div>
                `;
            });

            content += '</div>';
        } else {
            content += '<p style="color: var(--text-secondary); padding: 2rem; text-align: center;">此列表暂无歌曲</p>';
        }

        document.getElementById('data-content').innerHTML = content;
    }

    async editPlaylistName(index) {
        const playlist = this.currentUserData?.data?.userList?.[index];
        if (!playlist) return;

        const newName = await showInput('编辑歌单名称', '请输入新的歌单名称:', { defaultValue: playlist.name });
        if (!newName || newName === playlist.name) return;

        try {
            await this.request('/api/data/rename-playlist', {
                method: 'POST',
                body: JSON.stringify({
                    username: this.currentUserData.username,
                    playlistId: playlist.id,
                    newName: newName
                })
            });

            showSuccess('重命名成功！');
            await this.loadUserData();
            this.viewPlaylistDetails(index);
        } catch (err) {
            showError('重命名失败: ' + err.message);
        }
    }

    // 更新批量删除按钮状态
    updateBatchDeleteBtn() {
        const checkboxes = document.querySelectorAll('.song-checkbox:checked');
        const count = checkboxes.length;
        const btn = document.getElementById('batch-delete-btn');
        const countSpan = document.getElementById('selected-count');

        if (countSpan) countSpan.textContent = count;
        if (btn) btn.disabled = count === 0;

        // 更新全选复选框状态
        const allCheckboxes = document.querySelectorAll('.song-checkbox');
        const selectAllCheckbox = document.getElementById('select-all-checkbox');
        if (selectAllCheckbox && allCheckboxes.length > 0) {
            selectAllCheckbox.checked = count === allCheckboxes.length;
            selectAllCheckbox.indeterminate = count > 0 && count < allCheckboxes.length;
        }
    }

    // 全选/取消全选
    toggleAllSongs(checked) {
        document.querySelectorAll('.song-checkbox').forEach(cb => {
            cb.checked = checked;
        });
        this.updateBatchDeleteBtn();
    }

    // 全选
    selectAllSongs() {
        document.querySelectorAll('.song-checkbox').forEach(cb => {
            cb.checked = true;
        });
        this.updateBatchDeleteBtn();
    }

    // 反选
    invertSelection() {
        document.querySelectorAll('.song-checkbox').forEach(cb => {
            cb.checked = !cb.checked;
        });
        this.updateBatchDeleteBtn();
    }

    // 清空选择
    clearSelection() {
        document.querySelectorAll('.song-checkbox').forEach(cb => {
            cb.checked = false;
        });
        this.updateBatchDeleteBtn();
    }

    // 批量删除歌曲
    async batchDeleteSongs() {
        const checkboxes = document.querySelectorAll('.song-checkbox:checked');
        if (checkboxes.length === 0) return;

        const playlistIndex = this.currentPlaylistView;
        const playlist = this.currentUserData?.data?.userList?.[playlistIndex];
        if (!playlist) return;

        if (!(await showSelect('批量删除', `确定要删除选中的 ${checkboxes.length} 首歌曲吗？`, { danger: true }))) return;

        try {
            // 获取选中歌曲的索引（需要从大到小排序，避免删除时索引变化）
            const songIndices = Array.from(checkboxes)
                .map(cb => parseInt(cb.dataset.index))
                .sort((a, b) => b - a);

            await this.request('/api/data/batch-delete-songs', {
                method: 'POST',
                body: JSON.stringify({
                    username: this.currentUserData.username,
                    playlistId: playlist.id,
                    songIndices: songIndices
                })
            });

            showSuccess('批量删除成功！');
            await this.loadUserData();
            this.viewPlaylistDetails(playlistIndex);
        } catch (err) {
            showError('批量删除失败: ' + err.message);
        }
    }

    // 筛选歌曲
    filterSongs() {
        const searchText = document.getElementById('song-search')?.value.toLowerCase() || '';
        const rows = document.querySelectorAll('.song-row');

        rows.forEach(row => {
            const nameEl = row.querySelector('.song-col-name');
            const artistEl = row.querySelector('.song-col-artist');
            const name = nameEl?.textContent.toLowerCase() || '';
            const artist = artistEl?.textContent.toLowerCase() || '';

            if (name.includes(searchText) || artist.includes(searchText)) {
                row.style.display = '';
            } else {
                row.style.display = 'none';
            }
        });
    }

    // 排序歌曲
    sortSongs() {
        const sortValue = document.getElementById('song-sort')?.value;
        if (!sortValue) {
            // 恢复默认顺序 - 重新渲染
            if (typeof this.currentPlaylistView === 'number') {
                this.viewPlaylistDetails(this.currentPlaylistView);
            } else if (typeof this.currentPlaylistView === 'string') {
                this.viewSystemList(this.currentPlaylistView);
            }
            return;
        }

        const [field, order] = sortValue.split('-');
        const tbody = document.querySelector('.songs-table');
        const rows = Array.from(document.querySelectorAll('.song-row'));

        rows.sort((a, b) => {
            let aValue, bValue;

            if (field === 'name') {
                aValue = a.querySelector('.song-col-name')?.textContent || '';
                bValue = b.querySelector('.song-col-name')?.textContent || '';
            } else if (field === 'artist') {
                aValue = a.querySelector('.song-col-artist')?.textContent || '';
                bValue = b.querySelector('.song-col-artist')?.textContent || '';
            }

            const comparison = aValue.localeCompare(bValue, 'zh-CN');
            return order === 'asc' ? comparison : -comparison;
        });

        // 重新插入排序后的行
        const header = tbody.querySelector('.songs-table-header');
        rows.forEach(row => tbody.appendChild(row));
    }

    // 查看所有歌曲
    viewAllSongs() {
        const data = this.currentUserData?.data;
        if (!data) return;

        this.currentPlaylistView = 'all';
        const tabsContainer = document.getElementById('data-tabs-container');
        if (tabsContainer) tabsContainer.classList.add('hidden');

        // 收集所有歌曲
        let allSongs = [];

        // 添加试听列表
        if (data.defaultList && data.defaultList.length) {
            data.defaultList.forEach(song => {
                allSongs.push({ ...song, _source: '试听列表' });
            });
        }

        // 添加我的收藏
        if (data.loveList && data.loveList.length) {
            data.loveList.forEach(song => {
                allSongs.push({ ...song, _source: '我的收藏' });
            });
        }

        // 添加自定义列表中的歌曲
        if (data.userList && data.userList.length) {
            data.userList.forEach(list => {
                if (list.list && list.list.length) {
                    list.list.forEach(song => {
                        allSongs.push({ ...song, _source: list.name });
                    });
                }
            });
        }

        let content = `
            <div class="playlist-detail-header">
                <button onclick="app.renderCurrentDataTab()" class="btn-back">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                        <line x1="19" y1="12" x2="5" y2="12"/><polyline points="12 19 5 12 12 5"/>
                    </svg>
                    返回列表
                </button>
                <h3>所有歌曲</h3>
                <div class="playlist-detail-meta">
                    <span>总计 ${allSongs.length} 首歌曲</span>
                </div>
            </div>
        `;

        if (allSongs.length) {
            content += `
                <div class="search-sort-bar">
                    <div class="search-box">
                        <input type="text" id="song-search" placeholder="搜索歌曲、歌手..." oninput="app.filterSongs()">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                            <circle cx="11" cy="11" r="8"/><path d="m21 21-4.35-4.35"/>
                        </svg>
                    </div>
                    <select id="song-sort" onchange="app.sortSongs()" class="sort-select">
                        <option value="">默认排序</option>
                        <option value="name-asc">歌曲名 ↑</option>
                        <option value="name-desc">歌曲名 ↓</option>
                        <option value="artist-asc">歌手 ↑</option>
                        <option value="artist-desc">歌手 ↓</option>
                        <option value="source-asc">所属列表 ↑</option>
                        <option value="source-desc">所属列表 ↓</option>
                    </select>
                </div>
            `;
            content += '<div class="songs-table">';
            content += `
                <div class="songs-table-header">
                    <div class="song-col-index">#</div>
                    <div class="song-col-name">歌曲</div>
                    <div class="song-col-artist">歌手</div>
                    <div class="song-col-playlist">所属列表</div>
                </div>
            `;

            allSongs.forEach((song, songIndex) => {
                content += `
                    <div class="song-row">
                        <div class="song-col-index">${songIndex + 1}</div>
                        ${this.renderSongNameCell(song)}
                        <div class="song-col-artist" title="${this.escapeHtml(song.singer || '未知歌手')}">${this.escapeHtml(song.singer || '未知歌手')}</div>
                        <div class="song-col-playlist">${this.escapeHtml(song._source)}</div>
                    </div>
                `;
            });

            content += '</div>';
        } else {
            content += '<p style="color: var(--text-secondary); padding: 2rem; text-align: center;">暂无歌曲</p>';
        }

        document.getElementById('data-content').innerHTML = content;
    }

    async loadConfig() {
        try {
            const config = await this.request('/api/config');
            this.configLoaded = true;
            this.loadedConfig = config; // 保存原始配置，供 saveConfig 对比「需重启」字段是否变更
            // [方案甲] Subsonic 拆成独立视图后有自己的 <form id="subsonic-form">，
            // 这里把两个 form 的 elements 合并成一个视图，下面所有 form.elements['…'] 回显代码零改动。
            const cfgFormEl = document.getElementById('config-form');
            const subFormEl = document.getElementById('subsonic-form');
            const form = (cfgFormEl && subFormEl) ? {
                elements: new Proxy({}, {
                    get: (t, k) => (cfgFormEl.elements[k] || subFormEl.elements[k] || undefined)
                })
            } : (cfgFormEl || subFormEl);

            form.elements['serverName'].value = config.serverName || '';
            if (form.elements['log.level']) {
                form.elements['log.level'].value = config['log.level'] || 'off';
            }
            form.elements['maxSnapshotNum'].value = config.maxSnapshotNum || 10;
            form.elements['list.addMusicLocationType'].value = config['list.addMusicLocationType'] || 'top';
            form.elements['proxy.enabled'].checked = config['proxy.enabled'] || false;
            form.elements['proxy.header'].value = config['proxy.header'] || '';
            if (form.elements['proxy.all.enabled']) {
                form.elements['proxy.all.enabled'].checked = config['proxy.all.enabled'] || false;
            }
            if (form.elements['proxy.all.address']) {
                form.elements['proxy.all.address'].value = config['proxy.all.address'] || '';
            }
            // 细分代理：enabled 为 undefined -> 沿用统一代理
            ['music', 'customSource', 'app'].forEach(cat => {
                const modeSel = form.elements[`proxy.${cat}.mode`];
                if (modeSel) {
                    const enabled = config[`proxy.${cat}.enabled`];
                    modeSel.value = enabled === undefined || enabled === null ? 'inherit' : (enabled ? 'on' : 'off');
                }
                const addrEl = form.elements[`proxy.${cat}.address`];
                if (addrEl) addrEl.value = config[`proxy.${cat}.address`] || '';
            });
            this.updateProxyFieldsVisibility();
            if (form.elements['user.enablePath']) {
                form.elements['user.enablePath'].checked = config['user.enablePath'] !== false;
            }
            if (form.elements['user.enableRoot']) {
                form.elements['user.enableRoot'].checked = config['user.enableRoot'] === true;
            }
            if (form.elements['user.enablePublicRestriction']) {
                form.elements['user.enablePublicRestriction'].checked = config['user.enablePublicRestriction'] === true;
            }
            if (form.elements['user.enablePublicNonAdminLocalMusic']) {
                form.elements['user.enablePublicNonAdminLocalMusic'].checked = config['user.enablePublicNonAdminLocalMusic'] === true;
            }
            if (form.elements['user.enablePublicNonAdminBrowserDownload']) {
                form.elements['user.enablePublicNonAdminBrowserDownload'].checked = config['user.enablePublicNonAdminBrowserDownload'] !== false;
            }
            if (form.elements['user.enablePublicNonAdminServerCache']) {
                form.elements['user.enablePublicNonAdminServerCache'].checked = config['user.enablePublicNonAdminServerCache'] === true;
            }
            this.togglePublicNonAdminLocalMusicVisibility();
            if (form.elements['user.enablePublicFavorites']) {
                form.elements['user.enablePublicFavorites'].checked = config['user.enablePublicFavorites'] === true;
            }
            if (form.elements['user.enablePublicNonAdminAccess']) {
                form.elements['user.enablePublicNonAdminAccess'].checked = config['user.enablePublicNonAdminAccess'] === true;
            }
            this.togglePublicNonAdminAccessVisibility();
            if (form.elements['user.enableLoginCacheRestriction']) {
                form.elements['user.enableLoginCacheRestriction'].checked = config['user.enableLoginCacheRestriction'] === true;
            }
            if (form.elements['user.enableCacheSizeLimit']) {
                form.elements['user.enableCacheSizeLimit'].checked = config['user.enableCacheSizeLimit'] === true;
            }
            if (form.elements['user.cacheSizeLimit']) {
                form.elements['user.cacheSizeLimit'].value = config['user.cacheSizeLimit'] || 2000;
            }
            if (form.elements['cache.maxAgeDays']) {
                // 0 是合法值（永久保留），不能用 || 兜底，否则 0 会被显示成默认 14
                const maxAge = config['cache.maxAgeDays'];
                form.elements['cache.maxAgeDays'].value = (maxAge === undefined || maxAge === null || maxAge === '') ? 14 : maxAge;
            }
            if (form.elements['system.allowUnsafeVM']) {
                form.elements['system.allowUnsafeVM'].checked = config['system.allowUnsafeVM'] === true;
            }
            if (form.elements['singer.sourcePriority']) {
                form.elements['singer.sourcePriority'].value = config['singer.sourcePriority'] || 'tx,wy';
            }
            // 密码类字段后端不回传明文：一律清空，用 placeholder 提示是否已设置，留空即不修改
            [['admin.password', config.adminPasswordSet, '用于登录控制台和播放器管理员'],
             ['player.password', config.playerPasswordSet, '播放器专属密码'],
             ['webdav.password', config.webdavPasswordSet, '留空＝不修改']].forEach(([name, isSet, emptyHint]) => {
                const el = form.elements[name];
                if (!el) return;
                el.value = '';
                el.placeholder = isSet ? '已设置，留空则不修改' : emptyHint;
            });

            // Web播放器配置
            if (form.elements['player.name']) {
                form.elements['player.name'].value = config['player.name'] || 'LX Music Web';
            }
            if (form.elements['player.enableAuth']) {
                form.elements['player.enableAuth'].checked = config['player.enableAuth'] === true;
            }

            // 汽水试听兜底
            if (form.elements['soda.allowPreview']) {
                form.elements['soda.allowPreview'].checked = config['soda.allowPreview'] === true;
            }
            if (form.elements['soda.previewTtlHours']) {
                form.elements['soda.previewTtlHours'].value = config['soda.previewTtlHours'] || 168;
            }

            // 统一告警（pushplus）：token 只回显「是否已设置」，类目按逗号串勾选
            if (form.elements['notify.enabled']) {
                form.elements['notify.enabled'].checked = config['notify.enabled'] !== false;
            }
            if (form.elements['notify.pushplus.token']) {
                form.elements['notify.pushplus.token'].value = '';
                form.elements['notify.pushplus.token'].placeholder = config['notify.pushplus.tokenSet']
                    ? '已设置，留空则不修改' : '在 pushplus.plus 微信扫码登录后复制';
            }
            {
                const cats = String(config['notify.categories'] || 'risk,dailyFail,device,ticket').split(',').map(s => s.trim());
                ['risk', 'dailyFail', 'device', 'ticket', 'kgActivate', 'dailyReport'].forEach(c => {
                    const el = form.elements[`notify.cat.${c}`];
                    if (el) el.checked = cats.includes(c);
                });
            }

            // WebDAV 配置
            if (form.elements['webdav.enable']) {
                form.elements['webdav.enable'].checked = config['webdav.enable'] === true;
            }
            this.toggleWebdavVisibility();
            if (form.elements['webdav.url']) {
                form.elements['webdav.url'].value = config['webdav.url'] || '';
            }
            if (form.elements['webdav.username']) {
                form.elements['webdav.username'].value = config['webdav.username'] || '';
            }
            if (form.elements['webdav.syncPath']) {
                form.elements['webdav.syncPath'].value = config['webdav.syncPath'] || '/lx-sync';
            }
            if (form.elements['webdav.backupPath']) {
                form.elements['webdav.backupPath'].value = config['webdav.backupPath'] || '/lx-sync-backups';
            }
            if (form.elements['sync.interval']) {
                form.elements['sync.interval'].value = config['sync.interval'] || 60;
            }
            if (form.elements['sync.backupInterval']) {
                form.elements['sync.backupInterval'].value = config['sync.backupInterval'] || 24;
            }
            if (form.elements['webdav.excludeCache']) {
                form.elements['webdav.excludeCache'].checked = config['webdav.excludeCache'] === true;
            }
            if (form.elements['webdav.excludeMusic']) {
                form.elements['webdav.excludeMusic'].checked = config['webdav.excludeMusic'] === true;
            }

            // 本地配置备份
            if (form.elements['configBackup.enable']) {
                form.elements['configBackup.enable'].checked = config['configBackup.enable'] !== false;
            }
            if (form.elements['configBackup.retentionDays']) {
                form.elements['configBackup.retentionDays'].value = config['configBackup.retentionDays'] || 7;
            }
            if (form.elements['configBackup.dir']) {
                form.elements['configBackup.dir'].value = config['configBackup.dir'] || '';
            }
            if (form.elements['snapshot.backupPath']) {
                form.elements['snapshot.backupPath'].value = config['snapshot.backupPath'] || '';
            }

            // 音源平台可用性巡检
            if (form.elements['customSource.probe.enabled']) {
                form.elements['customSource.probe.enabled'].checked = config['customSource.probe.enabled'] !== false;
            }
            if (form.elements['customSource.probe.intervalMinutes']) {
                form.elements['customSource.probe.intervalMinutes'].value = config['customSource.probe.intervalMinutes'] || 360;
            }
            if (form.elements['customSource.probe.concurrency']) {
                form.elements['customSource.probe.concurrency'].value = config['customSource.probe.concurrency'] || 6;
            }
            if (form.elements['customSource.probe.failThreshold']) {
                form.elements['customSource.probe.failThreshold'].value = config['customSource.probe.failThreshold'] || 2;
            }
            if (form.elements['customSource.probe.demoteThreshold']) {
                const demote = Number(config['customSource.probe.demoteThreshold']);
                form.elements['customSource.probe.demoteThreshold'].value = Number.isFinite(demote) ? demote : 1;
            }
            // 全平台失效满几天移除：0 是合法值（判定当轮即移除），不能用 || 兜底
            if (form.elements['customSource.probe.allDownDays']) {
                const allDownDays = Number(config['customSource.probe.allDownDays']);
                form.elements['customSource.probe.allDownDays'].value = Number.isFinite(allDownDays) ? allDownDays : 3;
            }
            // 复检间隔：0 是合法值（关闭），不能用 || 兜底
            if (form.elements['customSource.probe.restoreIntervalMinutes']) {
                const restoreMin = Number(config['customSource.probe.restoreIntervalMinutes']);
                form.elements['customSource.probe.restoreIntervalMinutes'].value =
                    Number.isFinite(restoreMin) ? restoreMin : 180;
            }
            if (form.elements['customSource.probe.autoDisablePlatform']) {
                form.elements['customSource.probe.autoDisablePlatform'].checked = config['customSource.probe.autoDisablePlatform'] !== false;
            }
            if (form.elements['customSource.probe.autoRemoveSource']) {
                form.elements['customSource.probe.autoRemoveSource'].checked = config['customSource.probe.autoRemoveSource'] !== false;
            }
            if (form.elements['customSource.probe.removeMode']) {
                form.elements['customSource.probe.removeMode'].value = config['customSource.probe.removeMode'] === 'delete' ? 'delete' : 'trash';
            }
            if (form.elements['customSource.trash.retentionDays']) {
                // 0 是合法值（永不清理），不能用 || 兜底成默认值
                form.elements['customSource.trash.retentionDays'].value =
                    String(config['customSource.trash.retentionDays'] ?? 3);
            }

            // URL路径配置
            if (form.elements['admin.path']) {
                form.elements['admin.path'].value = config['admin.path'] ?? '';
            }
            if (form.elements['player.path']) {
                const pPath = config['player.path'] ?? '/';
                form.elements['player.path'].value = pPath === '' ? '/' : pPath;
            }

            // [新增] 同时更新侧边栏链接
            const navPlayerLink = document.getElementById('nav-player-link');
            if (navPlayerLink) navPlayerLink.href = (config['player.path'] === '' ? '/' : (config['player.path'] ?? '/'));

            // Subsonic 配置
            if (form.elements['subsonic.enable']) {
                form.elements['subsonic.enable'].checked = config['subsonic.enable'] === true;
            }
            if (form.elements['subsonic.path']) {
                form.elements['subsonic.path'].value = config['subsonic.path'] || '/rest';
            }
            if (form.elements['subsonic.port']) {
                form.elements['subsonic.port'].value = config['subsonic.port'] || 0;
            }
            // Subsonic 独立端口开关：port>0 视为开启，切换端口输入框显隐
            const standaloneToggle = document.getElementById('subsonic-standalone-toggle');
            const standaloneFields = document.getElementById('subsonic-standalone-fields');
            const portErrEl = document.getElementById('subsonic-port-error');
            if (standaloneToggle && standaloneFields) {
                const enabled = (parseInt(config['subsonic.port']) || 0) > 0;
                standaloneToggle.checked = enabled;
                standaloneFields.classList.toggle('hidden', !enabled);
                standaloneToggle.onchange = () => {
                    const on = standaloneToggle.checked;
                    standaloneFields.classList.toggle('hidden', !on);
                    const portInput = form.elements['subsonic.port'];
                    if (on && (!portInput.value || parseInt(portInput.value) === 0)) {
                        portInput.value = 4050;
                    } else if (!on) {
                        portInput.value = 0;
                    }
                    if (portErrEl && !on) {
                        portErrEl.style.display = 'none';
                    }
                };
            }
            if (portErrEl) {
                const currentPort = parseInt(config['subsonic.port']) || 0;
                if (config.subsonicPortConflict && config.subsonicPortConflict.port === currentPort && currentPort > 0) {
                    portErrEl.textContent = `⚠️ 独立端口 ${currentPort} 启动失败（${config.subsonicPortConflict.error || '端口已被占用'}），配置未生效，请更换端口后保存并重启服务器。`;
                    portErrEl.style.display = 'block';
                } else {
                    portErrEl.style.display = 'none';
                }
            }
            if (form.elements['subsonic.onlineSearch']) {
                form.elements['subsonic.onlineSearch'].checked = config['subsonic.onlineSearch'] !== false;
            }
            if (form.elements['subsonic.onlineSearchMode']) {
                form.elements['subsonic.onlineSearchMode'].value = config['subsonic.onlineSearchMode'] || 'fallback';
            }
            if (form.elements['subsonic.onlineSearchSources']) {
                const searchSources = config['subsonic.onlineSearchSources'] || 'wy,tx,kw,kg,mg';
                form.elements['subsonic.onlineSearchSources'].value = searchSources;
                this.updateSearchSourcesTagUI(searchSources);
            }
            if (form.elements['subsonic.publicLeaderboards']) {
                form.elements['subsonic.publicLeaderboards'].checked = config['subsonic.publicLeaderboards'] === true;
            }
            if (form.elements['subsonic.leaderboardSource']) {
                const lbSource = config['subsonic.leaderboardSource'] || 'tx';
                form.elements['subsonic.leaderboardSource'].value = lbSource;
                this.updateLeaderboardSourceTagUI(lbSource);
            }
            if (form.elements['subsonic.sharedListMode']) {
                const mode = config['subsonic.sharedListMode'] || 'leaderboard';
                form.elements['subsonic.sharedListMode'].value = mode;
                this.updateTagGroupActive('tag-group-shared-mode', mode);
            }
            if (form.elements['subsonic.sharedListSort']) {
                const sort = config['subsonic.sharedListSort'] || 'hot';
                form.elements['subsonic.sharedListSort'].value = sort;
                this.updateTagGroupActive('tag-group-shared-sort', sort);
            }
            this.toggleSubsonicLeaderboardVisibility();
            if (form.elements['subsonic.lyricTranslation']) {
                form.elements['subsonic.lyricTranslation'].checked = config['subsonic.lyricTranslation'] !== false;
            }
            if (form.elements['subsonic.cacheOnPlay']) {
                form.elements['subsonic.cacheOnPlay'].checked = config['subsonic.cacheOnPlay'] === true;
            }
            if (form.elements['subsonic.playCacheFirst']) {
                form.elements['subsonic.playCacheFirst'].checked = config['subsonic.playCacheFirst'] !== false;
            }
            if (form.elements['subsonic.playCacheAnyQuality']) {
                form.elements['subsonic.playCacheAnyQuality'].checked = config['subsonic.playCacheAnyQuality'] !== false;
            }

            // 不喜欢 / 评分联动
            if (form.elements['subsonic.dislikeRating'] !== undefined) {
                form.elements['subsonic.dislikeRating'].value = String(config['subsonic.dislikeRating'] ?? 1);
            }
            if (form.elements['subsonic.hideDisliked']) {
                form.elements['subsonic.hideDisliked'].checked = config['subsonic.hideDisliked'] !== false;
            }
            if (form.elements['subsonic.dislikeCrossSource']) {
                form.elements['subsonic.dislikeCrossSource'].checked = config['subsonic.dislikeCrossSource'] === true;
            }
            if (form.elements['subsonic.dislikeNoRecommend']) {
                form.elements['subsonic.dislikeNoRecommend'].checked = config['subsonic.dislikeNoRecommend'] !== false;
            }
            if (form.elements['subsonic.dislikeDuetMode']) {
                form.elements['subsonic.dislikeDuetMode'].value = config['subsonic.dislikeDuetMode'] || 'any';
            }
            if (form.elements['subsonic.dislikeNormalizeName']) {
                form.elements['subsonic.dislikeNormalizeName'].checked = config['subsonic.dislikeNormalizeName'] !== false;
            }
            if (form.elements['subsonic.dislikeRequireSinger']) {
                form.elements['subsonic.dislikeRequireSinger'].checked = config['subsonic.dislikeRequireSinger'] !== false;
            }
            if (form.elements['subsonic.linkRatingToDislike']) {
                form.elements['subsonic.linkRatingToDislike'].checked = config['subsonic.linkRatingToDislike'] === true;
            }
            if (form.elements['subsonic.linkDislikeToRating']) {
                form.elements['subsonic.linkDislikeToRating'].checked = config['subsonic.linkDislikeToRating'] === true;
            }

            // 音质 / 源优选
            if (form.elements['subsonic.quality.enabled']) {
                form.elements['subsonic.quality.enabled'].checked = config['subsonic.quality.enabled'] !== false;
            }
            if (form.elements['subsonic.quality.priority']) {
                const qVal = config['subsonic.quality.priority'] || 'flac,320k,128k';
                form.elements['subsonic.quality.priority'].value = qVal;
                this.updateQualityPriorityTagUI(qVal);
            }
            if (form.elements['subsonic.quality.clientCapMode']) {
                form.elements['subsonic.quality.clientCapMode'].value = config['subsonic.quality.clientCapMode'] || 'soft';
            }
            if (form.elements['subsonic.source.priority']) {
                const sVal = config['subsonic.source.priority'] || 'kw,tx,wy,mg,kg';
                form.elements['subsonic.source.priority'].value = sVal;
                this.updateSourcePriorityTagUI(sVal);
            }
            if (form.elements['subsonic.source.crossPlatform']) {
                form.elements['subsonic.source.crossPlatform'].checked = config['subsonic.source.crossPlatform'] !== false;
            }
            if (form.elements['subsonic.source.autoSwitchCustom']) {
                form.elements['subsonic.source.autoSwitchCustom'].checked = config['subsonic.source.autoSwitchCustom'] !== false;
            }

            // 自定义歌曲目录配置
            if (form.elements['user.enableCustomMusicDir']) {
                form.elements['user.enableCustomMusicDir'].checked = config['user.enableCustomMusicDir'] === true;
            }
            const configJsPathRef = document.getElementById('config-js-path-ref');
            if (configJsPathRef && config.configFilePath) {
                configJsPathRef.textContent = config.configFilePath;
            }
            const configBackupJsPathRef = document.getElementById('config-backup-js-path-ref');
            if (configBackupJsPathRef && config.configFilePath) {
                configBackupJsPathRef.textContent = config.configFilePath;
            }
            this.initConfigPageUi();
        } catch (err) {
            console.error('Failed to load config:', err);
        }
    }

    /**
     * 系统配置页布局切换：cards（分组 → 卡片网格，默认）/ rows（设置行列表）。
     *
     * 只切 #config-form 上的 class，HTML 结构与字段 name 一律不动 —— 改结构会踩
     * 「name 契约 / 联动 id / 必在 form 内」三条硬约束（见手册 P-0961）。
     * 两套版式都留在代码里，靠 URL 切换：默认 cards，`?cfg=rows` 看行列表版本，
     * 不影响日常访问，也不把选择写进 localStorage（避免用户上次看过就再也回不到默认）。
     */
    applyConfigLayout() {
        const form = document.getElementById('config-form');
        if (!form) return;
        let layout = null;
        try {
            layout = new URLSearchParams(location.search).get('cfg');
        } catch (e) { }
        // 只在 URL 显式指定时切换，不做记忆：默认恒为「分组 + 卡片」，
        // 想回看行列表版本就访问 /admin/?cfg=rows（保存下来的对照版本）。
        const rows = layout === 'rows';
        form.classList.toggle('cfg-rows', rows);
        const view = document.getElementById('view-config');
        // 固定导航条是行列表变体专属样式，用 #view-config 上的同名 class 做作用域
        // （导航条在 <form> 之外，只靠 form 上的 class 选择不到）
        if (view) view.classList.toggle('cfg-rows', rows);
    }

    // ===== 系统配置页：分组导航 / 依赖锁定 / 页内跳转 =====
    initConfigPageUi() {
        this.applyConfigLayout();
        this.initConfigSearch();
        // 吸顶偏移必须按「真正的滚动容器」算。两种布局下原点不一样：
        //  · 桌面：#app 只给了 min-height，.main-content/.content-wrapper 都被内容撑到自然高度，
        //    滚动实际发生在 body 上 → 吸顶原点是视口顶部，而 .top-bar 正 sticky 在 top:0 且
        //    z-index 更高，偏移算小了导航条就被顶栏整条盖住（2026-11-04「往下翻就没了」）。
        //  · 移动端：.main-content 被限成 100vh + overflow hidden，滚动才真的发生在
        //    .content-wrapper 里 → 原点已是它自己的上沿（已含顶栏高度），不能再加一次。
        // 所以先判断谁在滚，再决定加不加顶栏高度。
        const syncStickyOffset = () => {
            const scroller = document.querySelector('.content-wrapper');
            const bar = document.querySelector('.top-bar');
            const cs = scroller ? getComputedStyle(scroller) : null;
            const scrollerScrolls = !!scroller && scroller.scrollHeight > scroller.clientHeight + 2;
            let offset = 0;
            if (scrollerScrolls) {
                offset = cs ? (parseFloat(cs.paddingTop) || 0) : 0;
            } else if (bar) {
                // 顶栏 sticky 在 top:0，吸顶时它的下沿就是自身高度。
                // 用 offsetHeight 而不是 rect.bottom：rect 会带上 .main-content 的 padding-top，
                // 页面没滚动时测出来会多 16px，钉住后中间就露出一条缝。
                offset = Math.round(bar.offsetHeight);
            }
            document.documentElement.style.setProperty('--cfg-sticky-top', offset + 'px');
            // 行列表变体的固定导航条要横向铺满整条内容区，靠这个变量把负外边距算准
            const padSide = cs ? (parseFloat(cs.paddingLeft) || 0) : 0;
            document.documentElement.style.setProperty('--cfg-gutter', padSide + 'px');
        };
        syncStickyOffset();
        if (!this._cfgStickyBound) {
            window.addEventListener('resize', syncStickyOffset);
            // 字体加载完顶栏高度会变一点，重算一次，别留半条缝
            if (document.fonts && document.fonts.ready) {
                document.fonts.ready.then(syncStickyOffset).catch(() => { });
            }
            this._cfgStickyBound = true;
        }

        const subnav = document.getElementById('config-subnav');
        if (subnav && !subnav.dataset.bound) {
            subnav.dataset.bound = '1';
            subnav.querySelectorAll('.config-subnav-item').forEach(btn => {
                btn.addEventListener('click', () => {
                    const el = document.getElementById(btn.dataset.target);
                    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
                    this.setConfigSubnavActive(btn.dataset.target);
                });
            });
            // 滚动时自动高亮当前分组
            const sections = Array.from(document.querySelectorAll('#config-form > .config-group'));
            if (sections.length && 'IntersectionObserver' in window) {
                const io = new IntersectionObserver((entries) => {
                    const visible = entries
                        .filter(e => e.isIntersecting)
                        .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0];
                    if (visible) this.setConfigSubnavActive(visible.target.id);
                }, { rootMargin: '-25% 0px -65% 0px', threshold: 0 });
                sections.forEach(s => io.observe(s));
            }
        }

        // 页内跳转按钮（跨分组 / 跨视图）
        // 注意：选择器不能限定在 #view-config 内 —— 配置分组拆到独立视图后
        // （Subsonic / WebDAV），写在那些视图里的跳转按钮会选不到、静默点不动（P-1476）。
        // 用 data-target 的值决定行为：命中视图名就切视图，命中元素 id 就滚动过去。
        document.querySelectorAll('.config-jump-btn').forEach(btn => {
            if (btn.dataset.bound) return;
            btn.dataset.bound = '1';
            btn.addEventListener('click', () => {
                const target = btn.dataset.target;
                if (!target) return;
                // 旧写法兼容：cfg-webdav-page 是历史遗留的视图别名
                if (target === 'cfg-webdav-page') {
                    this.switchView('webdav');
                    return;
                }
                const viewEl = document.getElementById('view-' + target);
                if (viewEl && !document.getElementById(target)) {
                    this.switchView(target);
                    return;
                }
                const el = document.getElementById(target);
                if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
                this.setConfigSubnavActive(target);
            });
        });

        this.refreshConfigDependentLocks();
        const form = document.getElementById('config-form');
        if (form && !form.dataset.lockBound) {
            form.dataset.lockBound = '1';
            form.querySelectorAll('input[type="checkbox"]').forEach(cb => {
                if (cb.name) cb.addEventListener('change', () => this.refreshConfigDependentLocks());
            });
        }
    }

    // ===== 系统配置页：配置项搜索 =====

    /** 一个设置项参与匹配的文本：可见文案 + 字段 name（方便按 config key 搜） */
    configItemSearchText(item) {
        if (!item.dataset.searchText) {
            const names = Array.from(item.querySelectorAll('[name]'))
                .map(el => el.getAttribute('name') || '')
                .join(' ');
            item.dataset.searchText = ((item.textContent || '') + ' ' + names).toLowerCase();
        }
        return item.dataset.searchText;
    }

    /** 绑定搜索框：输入即筛，Esc 清空，回车跳到第一个命中项 */
    initConfigSearch() {
        const input = document.getElementById('config-search-input');
        if (!input || input.dataset.bound) return;
        input.dataset.bound = '1';
        let timer = null;
        input.addEventListener('input', () => {
            clearTimeout(timer);
            // 防抖：每敲一个字都重排 90 多个设置项没必要
            timer = setTimeout(() => this.applyConfigSearch(input.value), 180);
        });
        input.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') {
                e.preventDefault();
                input.value = '';
                this.applyConfigSearch('');
            } else if (e.key === 'Enter') {
                e.preventDefault();
                const first = document.querySelector('#config-form .cfg-hit');
                if (first) first.scrollIntoView({ behavior: 'smooth', block: 'center' });
            }
        });
    }

    /**
     * 按关键词筛选配置项。
     * 只加/删 class（隐藏 + 高亮），不动 DOM 结构、不动 name —— 隐藏的字段照样随表单提交，
     * 所以搜索中途保存也不会丢配置。
     */
    applyConfigSearch(rawQuery) {
        const form = document.getElementById('config-form');
        if (!form) return;
        const countEl = document.getElementById('config-search-count');
        const q = String(rawQuery || '').trim().toLowerCase();

        form.querySelectorAll('.cfg-hit, .cfg-hidden').forEach(el => el.classList.remove('cfg-hit', 'cfg-hidden'));
        if (!q) {
            if (countEl) countEl.textContent = '';
            return;
        }

        const ITEM_SEL = '.config-card-body > .config-field, .config-card-body > .config-toggle-row,'
            + ' .config-card-body > .config-field-row, .config-card-body > .config-link-row';
        let hits = 0;
        let firstHit = null;

        Array.from(form.children)
            .filter(el => el.classList.contains('config-group'))
            .forEach(group => {
                let visibleCards = 0;
                group.querySelectorAll('.config-card').forEach(card => {
                    const headText = (card.querySelector('.config-card-header')?.textContent || '').toLowerCase();
                    const headMatched = headText.includes(q);
                    const items = Array.from(card.querySelectorAll(ITEM_SEL));
                    let cardVisible = false;

                    items.forEach(item => {
                        if (headMatched || this.configItemSearchText(item).includes(q)) {
                            item.classList.add('cfg-hit');
                            cardVisible = true;
                            hits++;
                            if (!firstHit) firstHit = item;
                        } else {
                            item.classList.add('cfg-hidden');
                        }
                    });

                    // 没有标准设置项的卡片（纯说明/危险操作块）退回整卡文本判断
                    if (!items.length) cardVisible = (card.textContent || '').toLowerCase().includes(q);
                    if (cardVisible) {
                        // 分割线与小标题在筛选态下没有意义，留着只会显示成一堆空行
                        card.querySelectorAll('.config-card-body > .config-divider, .config-card-body > .config-subhead')
                            .forEach(el => el.classList.add('cfg-hidden'));
                    }
                    card.classList.toggle('cfg-hidden', !cardVisible);
                    if (cardVisible) visibleCards++;
                });
                group.classList.toggle('cfg-hidden', visibleCards === 0);
            });

        if (countEl) countEl.textContent = hits > 0 ? `${hits} 项` : '无匹配';
        // 只剩一项时直接带用户过去，省得自己找
        if (hits === 1 && firstHit) firstHit.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }

    setConfigSubnavActive(id) {
        const nav = document.getElementById('config-subnav');
        let activeEl = null;
        document.querySelectorAll('#config-subnav .config-subnav-item').forEach(item => {
            const on = item.dataset.target === id;
            item.classList.toggle('active', on);
            if (on) activeEl = item;
        });
        // 窄屏时导航条横向可滚：当前分组要是滚出可视区，高亮等于没有，这里把它带回来
        if (nav && activeEl && nav.scrollWidth > nav.clientWidth + 1) {
            const left = activeEl.offsetLeft;
            const right = left + activeEl.offsetWidth;
            if (left < nav.scrollLeft || right > nav.scrollLeft + nav.clientWidth) {
                nav.scrollTo({ left: left - nav.clientWidth / 2 + activeEl.offsetWidth / 2, behavior: 'smooth' });
            }
        }
    }

    // 依赖父开关的输入框：父开关关闭时置灰只读（用 readOnly 而非 disabled，保证仍随表单提交）
    refreshConfigDependentLocks() {
        const form = document.getElementById('config-form');
        if (!form) return;
        form.querySelectorAll('[data-requires]').forEach(input => {
            const dep = form.elements[input.dataset.requires];
            const on = !!(dep && dep.checked);
            input.readOnly = !on;
            if (on) input.removeAttribute('data-locked');
            else input.setAttribute('data-locked', '1');
        });
    }

    toggleWebdavVisibility() {
        const webdavCb = document.querySelector('input[name="webdav.enable"]');
        const childWrapper = document.getElementById('webdav-options');
        const hintWrapper = document.getElementById('webdav-disabled-hint');
        if (webdavCb && childWrapper && hintWrapper) {
            // 用 .hidden 类切换，避免内联 display 覆盖卡片内的 flex 间距排版
            childWrapper.classList.toggle('hidden', !webdavCb.checked);
            hintWrapper.classList.toggle('hidden', webdavCb.checked);
        }
    }

    toggleSubsonicLeaderboardVisibility() {
        const lbCb = document.querySelector('input[name="subsonic.publicLeaderboards"]');
        const childWrapper = document.getElementById('subsonic-leaderboard-options');
        if (lbCb && childWrapper) {
            childWrapper.classList.toggle('hidden', !lbCb.checked);
        }
    }

    updateTagGroupActive(groupId, value) {
        const container = document.getElementById(groupId);
        if (!container) return;
        container.querySelectorAll('.tag-select-item').forEach(i => {
            i.classList.toggle('active', i.getAttribute('data-value') === value);
        });
    }

    initTagSelectors() {
        // 排行榜平台单选
        const lbContainer = document.getElementById('tag-group-leaderboard-source');
        if (lbContainer) {
            lbContainer.querySelectorAll('.tag-select-item').forEach(item => {
                item.addEventListener('click', () => {
                    const val = item.getAttribute('data-value');
                    const hiddenInput = document.querySelector('input[name="subsonic.leaderboardSource"]');
                    if (hiddenInput) hiddenInput.value = val;
                    lbContainer.querySelectorAll('.tag-select-item').forEach(i => i.classList.remove('active'));
                    item.classList.add('active');
                });
            });
        }
        // 共享歌单内容三态
        const modeContainer = document.getElementById('tag-group-shared-mode');
        if (modeContainer) {
            modeContainer.querySelectorAll('.tag-select-item').forEach(item => {
                item.addEventListener('click', () => {
                    const val = item.getAttribute('data-value');
                    const hiddenInput = document.querySelector('input[name="subsonic.sharedListMode"]');
                    if (hiddenInput) hiddenInput.value = val;
                    modeContainer.querySelectorAll('.tag-select-item').forEach(i => i.classList.remove('active'));
                    item.classList.add('active');
                });
            });
        }
        // 共享歌单排序
        const sortContainer = document.getElementById('tag-group-shared-sort');
        if (sortContainer) {
            sortContainer.querySelectorAll('.tag-select-item').forEach(item => {
                item.addEventListener('click', () => {
                    const val = item.getAttribute('data-value');
                    const hiddenInput = document.querySelector('input[name="subsonic.sharedListSort"]');
                    if (hiddenInput) hiddenInput.value = val;
                    sortContainer.querySelectorAll('.tag-select-item').forEach(i => i.classList.remove('active'));
                    item.classList.add('active');
                });
            });
        }

        // 在线搜索平台多选
        const searchContainer = document.getElementById('tag-group-search-sources');
        if (searchContainer) {
            searchContainer.querySelectorAll('.tag-select-item').forEach(item => {
                item.addEventListener('click', () => {
                    const hiddenInput = document.querySelector('input[name="subsonic.onlineSearchSources"]');
                    let activeVals = [];
                    item.classList.toggle('active');

                    searchContainer.querySelectorAll('.tag-select-item.active').forEach(act => {
                        activeVals.push(act.getAttribute('data-value'));
                    });

                    // 至少保留一个平台
                    if (activeVals.length === 0) {
                        item.classList.add('active');
                        activeVals.push(item.getAttribute('data-value'));
                    }

                    if (hiddenInput) hiddenInput.value = activeVals.join(',');
                });
            });
        }

        // 初始化音质及源优选拖拽排序标签
        this.updateQualityPriorityTagUI('flac,320k,128k');
        this.updateSourcePriorityTagUI('kw,tx,wy,mg,kg');
    }

    updateLeaderboardSourceTagUI(val) {
        const container = document.getElementById('tag-group-leaderboard-source');
        if (!container) return;
        container.querySelectorAll('.tag-select-item').forEach(item => {
            if (item.getAttribute('data-value') === val) {
                item.classList.add('active');
            } else {
                item.classList.remove('active');
            }
        });
    }

    updateSearchSourcesTagUI(valStr) {
        const container = document.getElementById('tag-group-search-sources');
        if (!container) return;
        const set = new Set((valStr || '').split(',').map(s => s.trim()).filter(Boolean));
        container.querySelectorAll('.tag-select-item').forEach(item => {
            const v = item.getAttribute('data-value');
            if (set.has(v)) {
                item.classList.add('active');
            } else {
                item.classList.remove('active');
            }
        });
    }

    renderSortableTagGroup(containerId, hiddenInputName, orderList, labelMap, allItems) {
        const container = document.getElementById(containerId);
        const hiddenInput = document.querySelector(`input[name="${hiddenInputName}"]`);
        if (!container) return;

        // 当前启用的项列表 (按照 orderList 顺序)
        const enabledOrder = [];
        const seen = new Set();
        (orderList || []).forEach(val => {
            val = String(val).trim();
            if (allItems.includes(val) && !seen.has(val)) {
                enabledOrder.push(val);
                seen.add(val);
            }
        });

        // 未在 orderList 中的项为禁用项，排在最后
        const disabledOrder = [];
        allItems.forEach(val => {
            if (!seen.has(val)) {
                disabledOrder.push(val);
            }
        });

        // 同步隐藏输入框值（仅启用的项参与配置与优选，逗号分隔）
        const syncHiddenInput = () => {
            const activeVals = [];
            container.querySelectorAll('.tag-sortable-item:not(.disabled)').forEach(el => {
                activeVals.push(el.getAttribute('data-value'));
            });
            if (hiddenInput) {
                hiddenInput.value = activeVals.join(',');
            }
        };

        const refreshBadgesAndOrder = () => {
            let activeIdx = 1;
            container.querySelectorAll('.tag-sortable-item').forEach(el => {
                const badge = el.querySelector('.tag-index-badge');
                if (el.classList.contains('disabled')) {
                    if (badge) badge.textContent = '-';
                    el.draggable = false;
                } else {
                    if (badge) badge.textContent = activeIdx++;
                    el.draggable = true;
                }
            });
            syncHiddenInput();
        };

        container.innerHTML = '';

        const createTagElement = (val, isDisabled) => {
            const tag = document.createElement('div');
            tag.className = `tag-select-item tag-sortable-item ${isDisabled ? 'disabled' : 'active'}`;
            tag.draggable = !isDisabled;
            tag.setAttribute('data-value', val);
            tag.innerHTML = `
                <span class="tag-index-badge">-</span>
                <svg class="tag-drag-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <line x1="8" y1="6" x2="16" y2="6"></line>
                    <line x1="8" y1="12" x2="16" y2="12"></line>
                    <line x1="8" y1="18" x2="16" y2="18"></line>
                </svg>
                <span class="tag-text">${labelMap[val] || val}</span>
                <span class="tag-toggle-btn" title="${isDisabled ? '点击启用并加入优选' : '点击禁用并移至末尾'}">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="width:12px;height:12px;">
                        ${isDisabled ? '<line x1="12" y1="5" x2="12" y2="19"></line><line x1="5" y1="12" x2="19" y2="12"></line>' : '<line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line>'}
                    </svg>
                </span>
            `;

            // 点击整块或点击按钮切换启用/禁用
            tag.addEventListener('click', (e) => {
                // 如果是拖拽动作触发的 click，不处理
                if (tag.dataset.wasDragged === 'true') {
                    delete tag.dataset.wasDragged;
                    return;
                }

                if (tag.classList.contains('disabled')) {
                    // 从禁用 -> 启用：插入到所有启用项的后面（即第一个 disabled 项前面）
                    tag.classList.remove('disabled');
                    tag.classList.add('active');
                    const toggleBtn = tag.querySelector('.tag-toggle-btn');
                    if (toggleBtn) {
                        toggleBtn.title = '点击禁用并移至末尾';
                        toggleBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="width:12px;height:12px;"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>';
                    }
                    const firstDisabled = container.querySelector('.tag-sortable-item.disabled');
                    if (firstDisabled && firstDisabled !== tag) {
                        container.insertBefore(tag, firstDisabled);
                    } else {
                        container.appendChild(tag);
                    }
                } else {
                    // 从启用 -> 禁用：直接移到最后变灰
                    // 至少保留一项可用
                    const remainingActive = container.querySelectorAll('.tag-sortable-item:not(.disabled)');
                    if (remainingActive.length <= 1) {
                        if (typeof this?.showToast === 'function') {
                            this.showToast('至少需要保留一个可用项', 'warning');
                        }
                        return;
                    }

                    tag.classList.remove('active');
                    tag.classList.add('disabled');
                    const toggleBtn = tag.querySelector('.tag-toggle-btn');
                    if (toggleBtn) {
                        toggleBtn.title = '点击启用并加入优选';
                        toggleBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="width:12px;height:12px;"><line x1="12" y1="5" x2="12" y2="19"></line><line x1="5" y1="12" x2="19" y2="12"></line></svg>';
                    }
                    // 移到末尾
                    container.appendChild(tag);
                }
                refreshBadgesAndOrder();
            });

            // 拖拽处理
            tag.addEventListener('dragstart', (e) => {
                if (tag.classList.contains('disabled')) {
                    e.preventDefault();
                    return;
                }
                tag.dataset.wasDragged = 'true';
                tag.classList.add('dragging');
                e.dataTransfer.effectAllowed = 'move';
                e.dataTransfer.setData('text/plain', val);
            });

            tag.addEventListener('dragend', () => {
                tag.classList.remove('dragging');
                container.querySelectorAll('.tag-sortable-item').forEach(el => el.classList.remove('drag-over'));
                refreshBadgesAndOrder();
                setTimeout(() => { delete tag.dataset.wasDragged; }, 100);
            });

            tag.addEventListener('dragover', (e) => {
                e.preventDefault();
                const dragging = container.querySelector('.dragging');
                if (!dragging || dragging === tag) return;
                // 拖拽只能在启用项之间排序，不能插到禁用项后面
                if (tag.classList.contains('disabled')) {
                    const firstDisabled = container.querySelector('.tag-sortable-item.disabled');
                    if (firstDisabled) {
                        container.insertBefore(dragging, firstDisabled);
                    }
                    return;
                }
                e.dataTransfer.dropEffect = 'move';
                const rect = tag.getBoundingClientRect();
                const next = (e.clientX - rect.left) > (rect.width / 2);
                container.insertBefore(dragging, next ? tag.nextSibling : tag);
            });

            tag.addEventListener('dragenter', (e) => {
                e.preventDefault();
                if (!tag.classList.contains('dragging') && !tag.classList.contains('disabled')) {
                    tag.classList.add('drag-over');
                }
            });

            tag.addEventListener('dragleave', () => {
                tag.classList.remove('drag-over');
            });

            return tag;
        };

        // 先渲染启用项，再渲染禁用项
        enabledOrder.forEach(val => container.appendChild(createTagElement(val, false)));
        disabledOrder.forEach(val => container.appendChild(createTagElement(val, true)));

        refreshBadgesAndOrder();
    }

    updateQualityPriorityTagUI(valStr) {
        const list = (valStr || '').split(',').map(s => s.trim()).filter(Boolean);
        const labelMap = {
            'flac': '无损 (flac)',
            '320k': '高品 (320k)',
            '128k': '标准 (128k)'
        };
        const allItems = ['flac', '320k', '128k'];
        this.renderSortableTagGroup('tag-group-quality-priority', 'subsonic.quality.priority', list, labelMap, allItems);
    }

    updateSourcePriorityTagUI(valStr) {
        const list = (valStr || '').split(',').map(s => s.trim()).filter(Boolean);
        const labelMap = {
            'kw': '酷我音乐 (kw)',
            'tx': 'QQ 音乐 (tx)',
            'wy': '网易云 (wy)',
            'mg': '咪咕音乐 (mg)',
            'kg': '酷狗音乐 (kg)'
        };
        const allItems = ['kw', 'tx', 'wy', 'mg', 'kg'];
        this.renderSortableTagGroup('tag-group-source-priority', 'subsonic.source.priority', list, labelMap, allItems);
    }

    togglePublicNonAdminAccessVisibility() {
        const favCb = document.querySelector('input[name="user.enablePublicFavorites"]');
        const childWrapper = document.getElementById('public-non-admin-access-wrapper');
        if (favCb && childWrapper) {
            childWrapper.classList.toggle('hidden', !favCb.checked);
        }
    }

    togglePublicNonAdminLocalMusicVisibility() {
        const resCb = document.querySelector('input[name="user.enablePublicRestriction"]');
        const childWrapper = document.getElementById('public-non-admin-local-music-wrapper');
        if (resCb && childWrapper) {
            childWrapper.classList.toggle('hidden', !resCb.checked);
        }
    }

    async saveConfig(silent = false) {
        if (!this.configLoaded) return;
        const form = document.getElementById('config-form');
        const formData = new FormData(form);
        // [方案甲] Subsonic 字段在独立视图的 #subsonic-form 里，合并进同一次保存
        const subFormEl = document.getElementById('subsonic-form');
        if (subFormEl) {
            for (const [k, v] of new FormData(subFormEl)) formData.append(k, v);
        }

        // 连接方式：至少保留一种，前端直接拦住（否则后端会静默把根路径改回开启）
        const enablePathCb = form.elements['user.enablePath'];
        const enableRootCb = form.elements['user.enableRoot'];
        if (enablePathCb && enableRootCb && !enablePathCb.checked && !enableRootCb.checked) {
            const noteEl = document.getElementById('user-path-note');
            if (noteEl) {
                noteEl.textContent = '⚠️「用户路径」与「根路径」至少要开启一种，否则客户端无法连接。';
                noteEl.classList.add('config-note--error');
                noteEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
            }
            showError('「用户路径」与「根路径」至少要开启一种');
            return;
        }
        const restorePathNote = () => {
            const noteEl = document.getElementById('user-path-note');
            if (noteEl) {
                noteEl.textContent = '两种方式可同时开启，但至少要保留一种，否则客户端无法连接。';
                noteEl.classList.remove('config-note--error');
            }
        };
        restorePathNote();

        // 路径校验
        const adminPath = (formData.get('admin.path') || '').trim();
        const playerPath = (formData.get('player.path') || '').trim();
        const errEl = document.getElementById('path-conflict-error');
        let pathError = '';

        if (!playerPath) {
            pathError = '⚠️ 播放器路径不能为空';
        } else if (!playerPath.startsWith('/')) {
            pathError = '⚠️ 播放器路径必须以 / 开头';
        } else if (adminPath !== '' && !adminPath.startsWith('/')) {
            pathError = '⚠️ 后台路径必须以 / 开头（或留空表示根路径）';
        } else if ((adminPath || '/') === (playerPath === '/' ? '/' : playerPath.replace(/\/+$/, ''))) {
            pathError = '⚠️ 后台管理路径与播放器路径不能相同';
        } else if (adminPath.startsWith('/api') || playerPath.startsWith('/api')) {
            pathError = '⚠️ 路径不能以 /api 开头（与 API 路由冲突）';
        }

        if (errEl) {
            errEl.textContent = pathError;
            errEl.style.display = pathError ? 'block' : 'none';
        }
        if (pathError) return;

        // 密码留空表示不修改：不放进 payload，后端也就不会覆盖
        const adminPasswordInput = formData.get('admin.password') || '';
        const playerPasswordInput = formData.get('player.password') || '';
        const webdavPasswordInput = formData.get('webdav.password') || '';

        const config = {
            serverName: formData.get('serverName'),
            'log.level': formData.get('log.level') || 'off',
            maxSnapshotNum: parseInt(formData.get('maxSnapshotNum')),
            'list.addMusicLocationType': formData.get('list.addMusicLocationType'),
            'proxy.enabled': formData.get('proxy.enabled') === 'on',
            'proxy.header': formData.get('proxy.header'),
            'proxy.all.enabled': formData.get('proxy.all.enabled') === 'on',
            'proxy.all.address': formData.get('proxy.all.address'),
            ...(() => {
                const out = {};
                ['music', 'customSource', 'app'].forEach(cat => {
                    const mode = formData.get(`proxy.${cat}.mode`);
                    // null = 沿用统一代理（服务端写回 undefined）
                    out[`proxy.${cat}.enabled`] = (mode === 'inherit' || mode == null) ? null : (mode === 'on');
                    out[`proxy.${cat}.address`] = formData.get(`proxy.${cat}.address`) || '';
                });
                return out;
            })(),
            'user.enablePath': formData.get('user.enablePath') === 'on',
            'user.enableRoot': formData.get('user.enableRoot') === 'on',
            'user.enablePublicRestriction': formData.get('user.enablePublicRestriction') === 'on',
            'user.enablePublicNonAdminLocalMusic': formData.get('user.enablePublicNonAdminLocalMusic') === 'on',
            'user.enablePublicNonAdminBrowserDownload': formData.get('user.enablePublicNonAdminBrowserDownload') === 'on',
            'user.enablePublicNonAdminServerCache': formData.get('user.enablePublicNonAdminServerCache') === 'on',
            'user.enablePublicFavorites': formData.get('user.enablePublicFavorites') === 'on',
            'user.enablePublicNonAdminAccess': formData.get('user.enablePublicNonAdminAccess') === 'on',
            'user.enableCustomMusicDir': formData.get('user.enableCustomMusicDir') === 'on',
            'user.enableLoginCacheRestriction': formData.get('user.enableLoginCacheRestriction') === 'on',
            'user.enableCacheSizeLimit': formData.get('user.enableCacheSizeLimit') === 'on',
            'user.cacheSizeLimit': parseInt(formData.get('user.cacheSizeLimit')) || 2000,
            // 留空 = 默认 14 天；填 0 = 永久保留（0 是合法值，不能用 || 兜底）
            'cache.maxAgeDays': (() => {
                const raw = formData.get('cache.maxAgeDays');
                if (raw === null || String(raw).trim() === '') return 14;
                const n = parseInt(String(raw));
                return Number.isFinite(n) && n >= 0 ? n : 14;
            })(),
            ...(adminPasswordInput ? { 'admin.password': adminPasswordInput } : {}),
            'player.name': (formData.get('player.name') || '').trim() || 'LX Music Web',
            'player.enableAuth': formData.get('player.enableAuth') === 'on',
            'soda.allowPreview': formData.get('soda.allowPreview') === 'on',
            'soda.previewTtlHours': Math.min(8760, Math.max(1, parseInt(formData.get('soda.previewTtlHours')) || 168)),
            // 统一告警（pushplus）：token 留空不放进 payload（后端不覆盖）
            ...(formData.get('notify.pushplus.token') ? { 'notify.pushplus.token': String(formData.get('notify.pushplus.token')).trim() } : {}),
            'notify.enabled': formData.get('notify.enabled') === 'on',
            'notify.categories': (() => {
                const cats = ['risk', 'dailyFail', 'device', 'ticket', 'kgActivate', 'dailyReport']
                    .filter(c => formData.get(`notify.cat.${c}`) === 'on');
                return cats.join(',');
            })(),
            ...(playerPasswordInput ? { 'player.password': playerPasswordInput } : {}),
            'webdav.enable': formData.get('webdav.enable') === 'on',
            'webdav.url': formData.get('webdav.url'),
            'webdav.username': formData.get('webdav.username'),
            ...(webdavPasswordInput ? { 'webdav.password': webdavPasswordInput } : {}),
            'webdav.syncPath': (formData.get('webdav.syncPath') || '').trim() || '/lx-sync',
            'webdav.backupPath': (formData.get('webdav.backupPath') || '').trim() || '/lx-sync-backups',
            'sync.interval': parseInt(formData.get('sync.interval')) || 60,
            'sync.backupInterval': parseInt(formData.get('sync.backupInterval')) || 24,
            'webdav.excludeCache': formData.get('webdav.excludeCache') === 'on',
            'webdav.excludeMusic': formData.get('webdav.excludeMusic') === 'on',
            'configBackup.enable': formData.get('configBackup.enable') === 'on',
            'configBackup.retentionDays': parseInt(formData.get('configBackup.retentionDays')) || 7,
            'configBackup.dir': (formData.get('configBackup.dir') || '').trim(),
            'snapshot.backupPath': (formData.get('snapshot.backupPath') || '').trim(),
            'customSource.probe.enabled': formData.get('customSource.probe.enabled') === 'on',
            'customSource.probe.intervalMinutes': parseInt(formData.get('customSource.probe.intervalMinutes')) || 360,
            'customSource.probe.concurrency': parseInt(formData.get('customSource.probe.concurrency')) || 6,
            'customSource.probe.failThreshold': parseInt(formData.get('customSource.probe.failThreshold')) || 2,
            'customSource.probe.demoteThreshold': (() => {
                // 0 是合法值（关闭降权档），不能像上面那样用 || 兜底成 1
                const v = parseInt(formData.get('customSource.probe.demoteThreshold'));
                return Number.isFinite(v) && v >= 0 ? v : 1;
            })(),
            // 全平台失效满几天移除：0 是合法值（当轮即移除），上限 90 天
            'customSource.probe.allDownDays': (() => {
                const v = parseInt(formData.get('customSource.probe.allDownDays'));
                return Number.isFinite(v) ? Math.min(90, Math.max(0, v)) : 3;
            })(),
            // 复检间隔：0 = 关闭该功能，非法输入回落 720
            'customSource.probe.restoreIntervalMinutes': (() => {
                const minutes = parseInt(formData.get('customSource.probe.restoreIntervalMinutes'));
                return Number.isFinite(minutes) ? Math.min(10080, Math.max(0, minutes)) : 180;
            })(),
            'customSource.probe.autoDisablePlatform': formData.get('customSource.probe.autoDisablePlatform') === 'on',
            'customSource.probe.autoRemoveSource': formData.get('customSource.probe.autoRemoveSource') === 'on',
            'customSource.probe.removeMode': formData.get('customSource.probe.removeMode') || 'trash',
            // 保留天数：0 = 永不清理；非法输入回落 30，别因为手滑变成永久留档
            'customSource.trash.retentionDays': (() => {
                const days = parseInt(formData.get('customSource.trash.retentionDays'));
                return Number.isFinite(days) ? Math.min(3650, Math.max(0, days)) : 30;
            })(),
            'admin.path': adminPath,
            'player.path': playerPath,
            'subsonic.enable': formData.get('subsonic.enable') === 'on',
            'subsonic.path': (formData.get('subsonic.path') || '').trim() || '/rest',
            'subsonic.port': parseInt(formData.get('subsonic.port')) || 0,
            'subsonic.onlineSearch': formData.get('subsonic.onlineSearch') === 'on',
            'subsonic.onlineSearchMode': formData.get('subsonic.onlineSearchMode') || 'fallback',
            'subsonic.onlineSearchSources': (formData.get('subsonic.onlineSearchSources') || '').trim() || 'wy,tx,kw,kg,mg',
            'subsonic.publicLeaderboards': formData.get('subsonic.publicLeaderboards') === 'on',
            'subsonic.leaderboardSource': (formData.get('subsonic.leaderboardSource') || '').trim() || 'tx',
            'subsonic.sharedListMode': (formData.get('subsonic.sharedListMode') || '').trim() || 'leaderboard',
            'subsonic.sharedListSort': (formData.get('subsonic.sharedListSort') || '').trim() || 'hot',
            'subsonic.lyricTranslation': formData.get('subsonic.lyricTranslation') === 'on',
            'subsonic.cacheOnPlay': formData.get('subsonic.cacheOnPlay') === 'on',
            'subsonic.playCacheFirst': formData.get('subsonic.playCacheFirst') === 'on',
            'subsonic.playCacheAnyQuality': formData.get('subsonic.playCacheAnyQuality') === 'on',
            'subsonic.dislikeRating': Number(formData.get('subsonic.dislikeRating') || 1),
            'subsonic.hideDisliked': formData.get('subsonic.hideDisliked') === 'on',
            'subsonic.dislikeCrossSource': formData.get('subsonic.dislikeCrossSource') === 'on',
            'subsonic.dislikeNoRecommend': formData.get('subsonic.dislikeNoRecommend') === 'on',
            'subsonic.dislikeDuetMode': formData.get('subsonic.dislikeDuetMode') || 'any',
            'subsonic.dislikeNormalizeName': formData.get('subsonic.dislikeNormalizeName') === 'on',
            'subsonic.dislikeRequireSinger': formData.get('subsonic.dislikeRequireSinger') === 'on',
            'subsonic.linkRatingToDislike': formData.get('subsonic.linkRatingToDislike') === 'on',
            'subsonic.linkDislikeToRating': formData.get('subsonic.linkDislikeToRating') === 'on',
            'subsonic.quality.enabled': formData.get('subsonic.quality.enabled') === 'on',
            'subsonic.quality.priority': (formData.get('subsonic.quality.priority') || '').trim() || 'flac,320k,128k',
            'subsonic.quality.clientCapMode': formData.get('subsonic.quality.clientCapMode') || 'soft',
            'subsonic.source.priority': (formData.get('subsonic.source.priority') || '').trim() || 'kw,tx,wy,mg,kg',
            'subsonic.source.crossPlatform': formData.get('subsonic.source.crossPlatform') === 'on',
            'subsonic.source.autoSwitchCustom': formData.get('subsonic.source.autoSwitchCustom') === 'on',
            'singer.sourcePriority': formData.get('singer.sourcePriority'),
            'system.allowUnsafeVM': formData.get('system.allowUnsafeVM') === 'on',
        };

        // [需要重启] 以下配置仅在进程启动时由 server.ts 读取
        // （startSubsonicStandaloneServer / handleStartServer），保存后不会即时生效，必须重启服务。
        // 检测本次保存是否实际修改了它们，若是则提示用户重启。
        const restartRequiredKeys = ['subsonic.enable', 'subsonic.port'];
        const prevConfig = this.loadedConfig || {};
        const changedRestartKeys = restartRequiredKeys.filter(k => {
            if (k === 'subsonic.port') return Number(config[k]) !== Number(prevConfig[k]);
            return config[k] !== prevConfig[k];
        });
        const needRestart = changedRestartKeys.length > 0;

        try {
            const res = await this.request('/api/config', {
                method: 'POST',
                body: JSON.stringify(config)
            });

            // 保存成功：清掉上一次的目录校验错误
            ['config-backup-dir-error', 'snapshot-path-error'].forEach(id => {
                const el = document.getElementById(id);
                if (el) {
                    el.textContent = '';
                    el.classList.add('hidden');
                }
            });

            // 如果密码改了，更新本地存储
            if (config['admin.password'] && config['admin.password'] !== this.password) {
                this.password = config['admin.password'];
                localStorage.setItem('lx_auth', config['admin.password']);
            }

            // 更新侧边栏播放器链接
            const navPlayerLink = document.getElementById('nav-player-link');
            if (navPlayerLink) navPlayerLink.href = playerPath === '' ? '/' : (playerPath ?? '/');

            // 保存成功后同步「已加载配置」，供下次保存对比
            this.loadedConfig = config;

            if (!silent) {
                if (res.warning) {
                    showInfo('配置保存成功！\n\n⚠️ 警告：' + res.warning);
                } else if (res.vmReloaded > 0) {
                    // 总闸由关转开：服务端已把「已加白但走 vm2 失败」的源重载成功
                    showSuccess(`配置保存成功！已重新加载 ${res.vmReloaded} 个已加白但之前加载失败的音源。`);
                } else {
                    showSuccess('配置保存成功！');
                }
                // 若改动了需重启才生效的配置，提醒并支持一键重启
                if (needRestart) {
                    const ok = await showSelect(
                        '需要重启服务器',
                        `你修改了以下「需重启才能生效」的配置：\n\n• ${changedRestartKeys.join('\n• ')}\n\n` +
                        `当前修改已保存，但必须重启 lx-server 后才会生效（例如 Subsonic 独立端口）。\n是否立即重启服务器？`,
                        { danger: true, confirmText: '立即重启', cancelText: '稍后手动重启' }
                    );
                    if (ok) {
                        try {
                            const r = await this.request('/api/restart', { method: 'POST' });
                            if (r.success) {
                                showSuccess('服务器正在重启，新配置（如 Subsonic 独立端口）将在重启后生效。\n\n页面将在 5 秒后自动刷新。');
                                setTimeout(() => window.location.reload(), 5000);
                            } else {
                                showError('重启失败: ' + (r.message || '未知错误'));
                            }
                        } catch (e) {
                            showError('重启请求失败: ' + e.message);
                        }
                    }
                }
            }
        } catch (err) {
            const msg = (err && err.message) ? err.message : '未知错误';
            // 后端对目录类配置做了「自动创建 + 写权限」校验，失败返回 422。
            // 把错误贴到对应输入框下方，避免只在弹窗里一闪而过。
            let hitEl = null;
            [['配置备份目录', 'config-backup-dir-error'],
             ['歌单快照备份路径', 'snapshot-path-error']].forEach(([keyword, id]) => {
                const el = document.getElementById(id);
                if (!el) return;
                const hit = msg.indexOf(keyword) !== -1;
                if (hit) {
                    el.textContent = '⚠️ ' + msg;
                    el.classList.remove('hidden');
                    hitEl = el;
                } else {
                    el.textContent = '';
                    el.classList.add('hidden');
                }
            });
            if (hitEl) hitEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
            if (!silent) showError('配置保存失败: ' + msg);
            throw err;
        }
    }

    async loadLogs(isAuto = false) {
        const logType = document.getElementById('log-type-select')?.value || 'app';

        try {
            const data = await this.request(`/api/logs?type=${logType}&lines=200`);
            const container = document.getElementById('logs-content');
            if (!container) return;

            const titleEl = document.getElementById('terminal-active-type');
            if (titleEl) {
                const labelMap = { app: 'app.log', access: 'access.log', login: 'login.log', token: 'token.log', errors: 'error.log' };
                titleEl.textContent = labelMap[logType] || `${logType}.log`;
            }

            // 检查用户是否正处于向上滚动浏览历史状态
            const isNearBottom = container.scrollHeight - container.clientHeight <= container.scrollTop + 60;

            if (data.logs && data.logs.length) {
                const countEl = document.getElementById('terminal-line-count');
                if (countEl) countEl.textContent = `${data.logs.length} 行`;

                container.innerHTML = data.logs
                    .filter(line => line.trim())
                    .map(line => {
                        let formatted = this.escapeHtml(line);
                        // Highlight log levels
                        formatted = formatted
                            .replace(/\[(INFO|info)\]/g, '<span class="log-tag-info">INFO</span>')
                            .replace(/\[(WARN|warn|WARNING)\]/g, '<span class="log-tag-warn">WARN</span>')
                            .replace(/\[(ERROR|error|ERR)\]/g, '<span class="log-tag-error">ERROR</span>')
                            .replace(/^(\d{4}[-/]\d{2}[-/]\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d{3})?)/, '<span class="log-time-tag">$1</span>');
                        return `<div class="log-line">${formatted}</div>`;
                    })
                    .join('');

                // 首次或者用户停留在底部时自动贴底
                if (!isAuto || isNearBottom) {
                    container.scrollTop = container.scrollHeight;
                }
            } else {
                container.innerHTML = '<p style="color: var(--text-secondary); text-align: center; padding: 2rem;">暂无日志数据</p>';
            }
        } catch (err) {
            if (!isAuto) {
                document.getElementById('logs-content').innerHTML = '<p style="color: var(--accent-error); text-align: center; padding: 2rem;">加载日志失败</p>';
            }
        }
    }

    startLogsAutoRefresh() {
        this.stopLogsAutoRefresh();
        this.logsRefreshTimer = setInterval(() => {
            const toggle = document.getElementById('logs-auto-refresh-toggle');
            if (this.currentView === 'logs' && (!toggle || toggle.checked)) {
                this.loadLogs(true);
            }
        }, 3000);
    }

    stopLogsAutoRefresh() {
        if (this.logsRefreshTimer) {
            clearInterval(this.logsRefreshTimer);
            this.logsRefreshTimer = null;
        }
    }

    closeModal() {
        document.getElementById('modal').classList.add('hidden');
    }

    async request(url, options = {}) {
        const defaultOptions = {
            headers: {
                'Content-Type': 'application/json',
                'X-Frontend-Auth': this.password
            }
        };

        const response = await fetch(API_BASE + url, { ...defaultOptions, ...options });

        if (response.status === 401) {
            this.logout();
            throw new Error('Unauthorized');
        }

        if (!response.ok) {
            const text = await response.text();
            let errMsg = text || 'Request failed';
            try {
                const json = JSON.parse(text);
                if (json && (json.error || json.message)) {
                    errMsg = json.error || json.message;
                }
            } catch { }
            throw new Error(errMsg);
        }

        return response.json();
    }

    formatUptime(seconds) {
        if (!seconds) return '0h';
        const hours = Math.floor(seconds / 3600);
        const minutes = Math.floor((seconds % 3600) / 60);
        if (hours > 24) {
            const days = Math.floor(hours / 24);
            return `${days}d ${hours % 24}h`;
        }
        return `${hours}h ${minutes}m`;
    }

    formatMemory(bytes) {
        return (bytes / 1024 / 1024).toFixed(1) + ' MB';
    }

    escapeHtml(text) {
        const div = document.createElement('div');
        div.textContent = text;
        return div.innerHTML;
    }
    // ========== WebDAV 功能 ==========

    async testWebDAV() {
        try {
            const result = await this.request('/api/webdav/test', { method: 'POST' });
            if (result.success) {
                showSuccess('✅ WebDAV连接成功！\n' + result.message);
            } else {
                showError('❌ WebDAV连接失败\n' + result.message);
            }
        } catch (err) {
            showError('❌ 连接失败: ' + err.message);
        }
    }

    // 代理地址输入框只在真正需要填地址时出现：
    // - 统一代理开关关闭 -> 隐藏统一代理地址
    // - 细分选「沿用统一代理」或「直连」 -> 隐藏该类的地址
    updateProxyFieldsVisibility() {
        const form = document.getElementById('config-form');
        if (!form) return;
        const allField = document.getElementById('proxy-all-address-field');
        if (allField) {
            allField.style.display = form.elements['proxy.all.enabled']?.checked ? '' : 'none';
        }
        ['music', 'customSource', 'app'].forEach(cat => {
            const field = document.getElementById(`proxy-${cat}-address-field`);
            if (!field) return;
            field.style.display = form.elements[`proxy.${cat}.mode`]?.value === 'on' ? '' : 'none';
        });
    }

    async testProxy(addressOverride) {
        const address = addressOverride !== undefined
            ? addressOverride
            : (document.querySelector('input[name="proxy.all.address"]')?.value || '');
        if (!address) {
            showInfo('请输入代理地址');
            return;
        }

        showInfo('正在测试代理，请稍候...');
        try {
            const result = await this.request('/api/config/test-proxy', {
                method: 'POST',
                body: JSON.stringify({ address })
            });

            if (result.success) {
                showSuccess('✅ ' + result.message);
            } else {
                showError('❌ ' + result.message);
            }
        } catch (err) {
            showError('❌ 测试失败: ' + err.message);
        }
    }

    async backupToWebDAV() {
        if (!(await showSelect('WebDAV 备份', '确定要创建全量备份并上传到 WebDAV 吗？\n\n系统将自动扫描本地数据、压缩打包为 ZIP 并流式传输至云端。'))) return;

        const statusEl = document.getElementById('sync-status-content');
        if (statusEl) {
            statusEl.innerHTML = '<div style="display:flex;align-items:center;gap:0.6rem;color:var(--accent-primary);"><span class="task-spinner" style="width:18px;height:18px;"></span><span>正在扫描本地文件并打包上传...</span></div>';
        }
        this.showProgress(true, '全量 ZIP 备份与云端归档', '正在扫描并打包服务器数据...');

        try {
            const result = await this.request('/api/webdav/backup', {
                method: 'POST',
                body: JSON.stringify({ force: true })
            });
            if (result.success) {
                if (statusEl) {
                    statusEl.innerHTML = '<p style="color: var(--accent-success); font-weight: 600;">✅ 全量备份已成功上传至 WebDAV 云端！</p>';
                }
                this.loadSyncLogs();
            } else {
                if (statusEl) {
                    statusEl.innerHTML = '<p style="color: var(--accent-error);">❌ 备份失败: 服务器返回异常</p>';
                }
            }
        } catch (err) {
            if (statusEl) {
                statusEl.innerHTML = '<p style="color: var(--accent-error);">❌ 备份失败: ' + this.escapeHtml(err.message) + '</p>';
            }
        }
    }

    async restoreFromWebDAV() {
        const modal = document.getElementById('restore-choice-modal');
        if (modal) {
            modal.classList.remove('hidden');
            this.switchRestoreTab('zip');
        } else {
            // 降级兼容
            this.executeZipRestore();
        }
    }

    closeRestoreModal() {
        document.getElementById('restore-choice-modal')?.classList.add('hidden');
    }

    switchRestoreTab(tab) {
        const zipBtn = document.getElementById('tab-btn-zip');
        const filesBtn = document.getElementById('tab-btn-files');
        const zipPanel = document.getElementById('restore-panel-zip');
        const filesPanel = document.getElementById('restore-panel-files');

        if (tab === 'zip') {
            zipBtn?.classList.add('active');
            filesBtn?.classList.remove('active');
            zipPanel?.classList.remove('hidden');
            filesPanel?.classList.add('hidden');
            this.loadBackupList();
        } else {
            filesBtn?.classList.add('active');
            zipBtn?.classList.remove('active');
            filesPanel?.classList.remove('hidden');
            zipPanel?.classList.add('hidden');
        }
    }

    async loadBackupList() {
        const container = document.getElementById('backup-list-container');
        if (!container) return;

        container.innerHTML = `
            <div style="text-align:center; padding: 2rem; color: var(--text-muted);">
                <span class="task-spinner" style="width:20px;height:20px;display:inline-block;vertical-align:middle;margin-right:6px;"></span>
                正在获取云端备份列表...
            </div>
        `;

        try {
            const res = await this.request('/api/webdav/backups', { method: 'GET' });
            if (res.success && res.backups && res.backups.length > 0) {
                let html = '<div class="backup-zip-list">';
                res.backups.forEach((item, index) => {
                    const isLatest = index === 0;
                    const sizeStr = item.size ? (item.size / (1024 * 1024)).toFixed(1) + ' MB' : '大小未知';
                    const timeStr = item.timeStr || (item.time ? new Date(item.time).toLocaleString() : '未知时间');
                    const escapedFilename = this.escapeHtml(item.filename || item.basename);
                    const escapedBasename = this.escapeHtml(item.basename);

                    html += `
                        <div class="backup-zip-card ${isLatest ? 'latest' : ''}">
                            <div class="backup-zip-info">
                                <div class="backup-zip-name">
                                    <span>📦 ${escapedBasename}</span>
                                    ${isLatest ? '<span class="backup-latest-tag">最新快照</span>' : ''}
                                </div>
                                <div class="backup-zip-meta">
                                    <span>🕒 备份时间: ${timeStr}</span>
                                    <span>💾 体积: ${sizeStr}</span>
                                </div>
                            </div>
                            <div class="backup-zip-actions">
                                <button type="button" class="btn-primary restore-btn-single" onclick="app.executeZipRestore('${escapedFilename}', '${escapedBasename}')">
                                    恢复此快照
                                </button>
                                <button type="button" class="btn-danger-outline backup-del-btn" title="删除此备份" onclick="app.executeDeleteBackup('${escapedFilename}', '${escapedBasename}')">
                                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="width: 15px; height: 15px;">
                                        <polyline points="3 6 5 6 21 6"></polyline>
                                        <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
                                    </svg>
                                    删除
                                </button>
                            </div>
                        </div>
                    `;
                });
                html += '</div>';
                container.innerHTML = html;
            } else {
                container.innerHTML = `
                    <div style="text-align:center; padding: 2rem; color: var(--text-muted); background: rgba(0,0,0,0.2); border-radius: 12px;">
                        <p style="margin: 0; font-size: 0.9rem;">⚠️ 云端备份目录暂无可恢复的 ZIP 备份文件</p>
                        <p style="margin: 6px 0 0 0; font-size: 0.78rem;">您可以先点击主页的「立即全量备份」进行首次归档。</p>
                    </div>
                `;
            }
        } catch (err) {
            container.innerHTML = `
                <div style="text-align:center; padding: 1.5rem; color: var(--accent-error);">
                    获取云端备份列表失败: ${this.escapeHtml(err.message)}
                </div>
            `;
        }
    }

    async executeDeleteBackup(targetFilename, targetBasename) {
        const displayName = targetBasename || targetFilename;
        if (!(await showSelect('删除云端备份', `确定要从 WebDAV 云端永久删除备份快照「${displayName}」吗？\n\n此操作不可撤销！`, { danger: true }))) return;

        try {
            showInfo(`正在删除备份: ${displayName}...`);
            const res = await this.request('/api/webdav/backup', {
                method: 'DELETE',
                body: JSON.stringify({ filename: targetFilename })
            });

            if (res.success) {
                showSuccess(`已成功删除备份: ${displayName}`);
                // 重新刷新备份列表
                this.loadBackupList();
                this.loadSyncLogs();
            } else {
                showError(`删除失败: ${res.message || '未知错误'}`);
            }
        } catch (err) {
            showError(`删除失败: ${err.message}`);
        }
    }

    async executeZipRestore(targetFilename, targetBasename) {
        const displayName = targetBasename ? `备份快照「${targetBasename}」` : '最新全量备份';
        if (!(await showSelect('全量 ZIP 恢复', `⚠️ 警告：恢复${displayName}将覆盖本地数据！\n\n确定要立即恢复吗？建议恢复前确保本地数据已妥善归档。`, { danger: true }))) return;

        this.closeRestoreModal();

        const statusEl = document.getElementById('sync-status-content');
        if (statusEl) {
            statusEl.innerHTML = `<div style="display:flex;align-items:center;gap:0.6rem;color:var(--accent-warning);"><span class="task-spinner" style="width:18px;height:18px;"></span><span>正在从云端下载并恢复${displayName}...</span></div>`;
        }
        this.showProgress(true, '全量快照还原', `正在从云端下载${displayName}并完全还原系统状态...`);

        try {
            const result = await this.request('/api/webdav/restore', {
                method: 'POST',
                body: JSON.stringify({ mode: 'zip', targetFilename: targetFilename || undefined })
            });
            if (result.success) {
                if (statusEl) {
                    statusEl.innerHTML = '<p style="color: var(--accent-success); font-weight: 600;">✅ 全量恢复成功！数据已更新，页面即将刷新...</p>';
                }
                setTimeout(() => location.reload(), 2000);
            } else {
                if (statusEl) {
                    statusEl.innerHTML = '<p style="color: var(--accent-error);">❌ 恢复失败</p>';
                }
            }
        } catch (err) {
            if (statusEl) {
                statusEl.innerHTML = '<p style="color: var(--accent-error);">❌ 恢复失败: ' + this.escapeHtml(err.message) + '</p>';
            }
        }
    }

    async executeScatteredRestore() {
        if (!(await showSelect('散文件增量恢复', '确定要从云端增量恢复散文件吗？\n\n系统将比对云端散列文件并下载新增或变动的文件，本地独有文件将予以保留。'))) return;

        this.closeRestoreModal();

        const statusEl = document.getElementById('sync-status-content');
        if (statusEl) {
            statusEl.innerHTML = '<div style="display:flex;align-items:center;gap:0.6rem;color:var(--accent-primary);"><span class="task-spinner" style="width:18px;height:18px;"></span><span>正在比对并增量恢复散文件...</span></div>';
        }
        this.showProgress(true, '散文件增量恢复', '正在比对云端散文件并增量下载还原...');

        try {
            const result = await this.request('/api/webdav/restore', {
                method: 'POST',
                body: JSON.stringify({ mode: 'files' })
            });
            if (result.success) {
                if (statusEl) {
                    statusEl.innerHTML = '<p style="color: var(--accent-success); font-weight: 600;">✅ 散文件已成功增量同步还原！</p>';
                }
                this.loadSyncLogs();
            } else {
                if (statusEl) {
                    statusEl.innerHTML = '<p style="color: var(--accent-error);">❌ 散文件恢复失败</p>';
                }
            }
        } catch (err) {
            if (statusEl) {
                statusEl.innerHTML = '<p style="color: var(--accent-error);">❌ 散文件恢复失败: ' + this.escapeHtml(err.message) + '</p>';
            }
        }
    }

    async syncFilesToWebDAV() {
        if (!(await showSelect('同步文件', '确定要强制同步所有本地文件到 WebDAV 吗？\n\n系统将自动检测文件变动并进行多线程增量传输。'))) return;

        const statusEl = document.getElementById('sync-status-content');
        if (statusEl) {
            statusEl.innerHTML = '<div style="display:flex;align-items:center;gap:0.6rem;color:var(--accent-primary);"><span class="task-spinner" style="width:18px;height:18px;"></span><span>正在比对本地与云端散文件...</span></div>';
        }
        this.showProgress(true, '批量文件多线程同步', '正在比对本地散文件并同步至云端...');

        try {
            const result = await this.request('/api/webdav/sync', { method: 'POST' });
            if (result.success) {
                if (statusEl) {
                    statusEl.innerHTML = '<p style="color: var(--accent-success); font-weight: 600;">✅ 散文件已全部同步至云端！</p>';
                }
                this.loadSyncLogs();
            } else {
                if (statusEl) {
                    statusEl.innerHTML = '<p style="color: var(--accent-error);">❌ 同步失败</p>';
                }
            }
        } catch (err) {
            if (statusEl) {
                statusEl.innerHTML = '<p style="color: var(--accent-error);">❌ 同步失败: ' + this.escapeHtml(err.message) + '</p>';
            }
        }
    }

    showProgress(show, title = '任务进行中', subtext = '正在与存储系统交互...') {
        const container = document.getElementById('sync-progress-container');
        if (!container) return;
        if (show) {
            container.classList.remove('hidden');
            const titleEl = document.getElementById('progress-title');
            const subtextEl = document.getElementById('progress-subtext');
            if (titleEl) titleEl.textContent = title;
            if (subtextEl) subtextEl.textContent = subtext;
            this.setTaskStep(1);
            this.updateProgress(0, '正在初始化...', '');
        } else {
            container.classList.add('hidden');
        }
    }

    setTaskStep(stepNumber) {
        const steps = ['prepare', 'pack', 'transfer', 'finish'];
        steps.forEach((stepName, idx) => {
            const stepIndex = idx + 1;
            const el = document.getElementById(`step-${stepName}`);
            const line = document.getElementById(`stepline-${stepIndex}`);
            if (el) {
                el.classList.remove('active', 'done');
                if (stepIndex < stepNumber) {
                    el.classList.add('done');
                } else if (stepIndex === stepNumber) {
                    el.classList.add('active');
                }
            }
            if (line) {
                line.classList.remove('active', 'done');
                if (stepIndex < stepNumber) {
                    line.classList.add('done');
                } else if (stepIndex === stepNumber) {
                    line.classList.add('active');
                }
            }
        });
    }

    updateProgress(percent, text, meta = '') {
        const bar = document.getElementById('progress-bar');
        const textEl = document.getElementById('progress-text');
        const badgeEl = document.getElementById('progress-percent-badge');
        const metaEl = document.getElementById('progress-meta');

        const clampedPercent = Math.max(0, Math.min(100, Math.round(percent)));
        if (bar) bar.style.width = `${clampedPercent}%`;
        if (textEl && text) textEl.textContent = text;
        if (badgeEl) badgeEl.textContent = `${clampedPercent}%`;
        if (metaEl && meta !== undefined) metaEl.textContent = meta;
    }

    // 辅助方法：生成歌曲标签 HTML
    renderSongTags(song) {
        let html = '<div class="song-meta-tags">';

        // 来源标签
        if (song.source) {
            html += `<span class="tag tag-source ${song.source}">${this.escapeHtml(song.source)}</span>`;
        }

        // 音质标签
        const qualitys = song.meta ? (song.meta._qualitys || song.meta.qualitys) : null;
        if (qualitys) {
            if (Array.isArray(qualitys)) {
                if (qualitys.some(q => q.type === 'flac24bit')) {
                    html += '<span class="tag tag-quality hr">Hi-Res</span>';
                } else if (qualitys.some(q => q.type === 'flac')) {
                    html += '<span class="tag tag-quality lossless">SQ</span>';
                } else if (qualitys.some(q => q.type === '320k')) {
                    html += '<span class="tag tag-quality high">HQ</span>';
                }
            } else {
                if (qualitys.flac24bit) {
                    html += '<span class="tag tag-quality hr">Hi-Res</span>';
                } else if (qualitys.flac) {
                    html += '<span class="tag tag-quality lossless">SQ</span>';
                } else if (qualitys['320k']) {
                    html += '<span class="tag tag-quality high">HQ</span>';
                }
            }
        }

        // 时长
        if (song.interval) {
            html += `<span class="tag tag-interval">${this.escapeHtml(song.interval)}</span>`;
        }

        html += '</div>';
        return html;
    }

    // 辅助方法：生成歌曲名称列 HTML（包含封面）
    renderSongNameCell(song, defaultCover = '') {
        const picUrl = song.img || song.picUrl || song.cover || song.meta?.picUrl || defaultCover || '';
        const coverHtml = picUrl
            ? `<img src="${this.escapeHtml(picUrl)}" class="song-cover" loading="lazy" referrerpolicy="no-referrer" alt="cover" onerror="this.onerror=null; this.style.display='none'; this.parentElement.insertAdjacentHTML('afterbegin', '<div class=\\'song-cover\\' style=\\'background: rgba(255,255,255,0.1); display: flex; align-items: center; justify-content: center;\\'>🎵</div>');">`
            : `<div class="song-cover" style="background: rgba(255,255,255,0.1); display: flex; align-items: center; justify-content: center;">🎵</div>`;

        const singerHtml = song.singer
            ? `<span class="song-singer-mobile">${this.escapeHtml(song.singer)}</span>`
            : '';

        return `
            <div class="song-col-name">
                ${coverHtml}
                <div class="song-info-wrapper min-w-0">
                    <span class="song-title-text dynamic-marquee truncate" title="${this.escapeHtml(song.name)}">${this.escapeHtml(song.name || '未知歌曲')}</span>
                    ${singerHtml}
                    ${this.renderSongTags(song)}
                </div>
            </div>
        `;
    }

    initSSE() {
        if (this.sseSource) return;

        const auth = this.password || localStorage.getItem('lx_auth');
        if (!auth) return;

        this.sseSource = new EventSource(`/api/webdav/progress?auth=${encodeURIComponent(auth)}`);

        this.sseSource.onmessage = (event) => {
            try {
                const data = JSON.parse(event.data);

                // 0. 分级告警：服务端只对 P0/P1 发此类消息（P2/噪声只在日志里）
                if (data.type === 'bug_alert') {
                    if (typeof window.showToast === 'function') {
                        const title = data.level === 'P0' ? '严重内部异常' : '需要关注';
                        const times = data.count > 1 ? `（第 ${data.count} 次）` : '';
                        window.showToast('error', `${title}：${data.message}${times}`, 6000);
                    }
                    return;
                }

                // 1. 实时日志推送
                if (data.type === 'sync_log' && data.log) {
                    this.appendLiveSyncLog(data.log);
                    return;
                }

                // 2. 备份进度处理
                if (data.type === 'backup') {
                    this.showProgress(true, '全量 ZIP 备份进行中', '正在将数据压缩并上传至云端');
                    if (data.status === 'preparing') {
                        this.setTaskStep(1);
                        this.updateProgress(2, data.message || '正在扫描与准备数据...', '');
                    } else if (data.status === 'packing') {
                        this.setTaskStep(2);
                        const percent = data.percent || (data.current && data.total ? Math.min(48, Math.round(5 + (data.current / data.total) * 43)) : 15);
                        const meta = data.total ? `打包进度: ${data.current || 0}/${data.total} 文件` : '';
                        this.updateProgress(percent, data.message || `正在压缩文件: ${data.file || ''}`, meta);
                    } else if (data.status === 'packed') {
                        this.setTaskStep(3);
                        this.updateProgress(50, data.message || '压缩包创建完成，准备传输...', '');
                    } else if (data.status === 'uploading') {
                        this.setTaskStep(3);
                        // 上传占用 50% ~ 98%
                        const uploadRatio = data.total > 0 ? (data.current / data.total) : 0;
                        const percent = Math.min(98, Math.round(50 + uploadRatio * 48));
                        const meta = `${this.formatFileSize(data.current)} / ${this.formatFileSize(data.total)}`;
                        this.updateProgress(percent, `正在上传云端: ${data.file || 'backup.zip'}`, meta);
                    } else if (data.status === 'success') {
                        this.setTaskStep(4);
                        this.updateProgress(100, '✅ 全量备份并上传完成！', '云端归档成功');
                        setTimeout(() => this.showProgress(false), 3500);
                        this.loadSyncLogs();
                    } else if (data.status === 'error') {
                        this.updateProgress(0, `❌ 备份失败: ${data.error || '未知错误'}`, '');
                        setTimeout(() => this.showProgress(false), 5000);
                    }
                } else if (data.type === 'sync') {
                    this.showProgress(true, '文件多线程同步中', '正在与 WebDAV 云端比对并同步变化');
                    if (data.status === 'start') {
                        this.setTaskStep(1);
                        this.updateProgress(5, `开始同步，共 ${data.total || 0} 个文件...`, '');
                    } else if (data.status === 'processing') {
                        this.setTaskStep(3);
                        const percent = data.total > 0 ? Math.min(99, Math.round((data.current / data.total) * 100)) : 50;
                        const meta = `已完成: ${data.current}/${data.total}`;
                        this.updateProgress(percent, `正在同步文件: ${data.file || ''}`, meta);
                    } else if (data.status === 'finish') {
                        this.setTaskStep(4);
                        const msg = data.message || (data.failCount > 0 ? `同步完成: ${data.successCount}成功，${data.failCount}失败/跳过` : '✅ 全部文件同步完成！');
                        const meta = `共处理 ${data.total || 0} 个文件`;
                        this.updateProgress(100, msg, meta);
                        setTimeout(() => this.showProgress(false), 3500);
                        this.loadSyncLogs();
                    } else if (data.status === 'error') {
                        this.updateProgress(0, `❌ 同步失败: ${data.message || '未知错误'}`, '');
                        setTimeout(() => this.showProgress(false), 6000);
                    }
                } else if (data.type === 'restore') {
                    this.showProgress(true, '从云端恢复数据中', '正在拉取云端快照并还原本地');
                    if (data.status === 'start') {
                        this.setTaskStep(1);
                        this.updateProgress(5, data.message || '正在检索云端数据列表...', '');
                    } else if (data.status === 'downloading') {
                        this.setTaskStep(3);
                        this.updateProgress(35, data.message || '正在从云端下载备份包...', '');
                    } else if (data.status === 'extracting') {
                        this.setTaskStep(2);
                        this.updateProgress(75, data.message || '正在解压并恢复数据文件...', '');
                    } else if (data.status === 'processing') {
                        this.setTaskStep(3);
                        const percent = data.total > 0 ? Math.min(95, Math.round((data.current / data.total) * 100)) : 50;
                        this.updateProgress(percent, `正在还原: ${data.file || ''}`, `进度: ${data.current}/${data.total}`);
                    } else if (data.status === 'finish') {
                        this.setTaskStep(4);
                        this.updateProgress(100, '✅ 数据恢复完成！', '页面即将刷新生效');
                        setTimeout(() => this.showProgress(false), 3500);
                        this.loadSyncLogs();
                    } else if (data.status === 'error') {
                        this.updateProgress(0, `❌ 恢复失败: ${data.message || '未知错误'}`, '');
                        setTimeout(() => this.showProgress(false), 6000);
                    }
                }
            } catch (e) {
                console.error('SSE Parse Error:', e);
            }
        };

        this.sseSource.onerror = (err) => {
            // 连接失败不报错，静默重试
        };
    }

    appendLiveSyncLog(log) {
        const container = document.getElementById('sync-logs-content');
        if (!container) return;

        // 清理“暂无日志”提示
        const emptyTip = container.querySelector('.sync-empty-tip');
        if (emptyTip) emptyTip.remove();

        const logItem = document.createElement('div');
        logItem.className = 'sync-log-item new-log-flash';
        logItem.innerHTML = `
            <div class="log-info">
                <span class="log-type log-type-${log.type}">${this.getLogTypeText(log.type)}</span>
                <span class="log-file">${this.escapeHtml(log.file)}</span>
                ${log.message ? `<div style="font-size: 0.75rem; color: var(--text-muted); margin-top: 0.25rem;">${this.escapeHtml(log.message)}</div>` : ''}
            </div>
            <div style="display: flex; align-items: center; gap: 1rem;">
                <span class="log-status log-status-${log.status}">${log.status === 'success' ? '成功' : '失败'}</span>
                <span class="log-time">${this.formatTime(log.timestamp)}</span>
            </div>
        `;

        container.insertBefore(logItem, container.firstChild);

        // 限制最大保留 100 条
        while (container.children.length > 100) {
            container.removeChild(container.lastChild);
        }
    }

    async loadSyncLogs() {
        try {
            const data = await this.request('/api/webdav/logs');
            const container = document.getElementById('sync-logs-content');
            if (!container) return;

            if (!data.logs || data.logs.length === 0) {
                container.innerHTML = '<p class="sync-empty-tip" style="color: var(--text-secondary); padding: 2.5rem; text-align: center;">暂无同步日志</p>';
                return;
            }

            container.innerHTML = data.logs.map(log => `
            <div class="sync-log-item">
                <div class="log-info">
                    <span class="log-type log-type-${log.type}">${this.getLogTypeText(log.type)}</span>
                    <span class="log-file">${this.escapeHtml(log.file)}</span>
                    ${log.message ? `<div style="font-size: 0.75rem; color: var(--text-muted); margin-top: 0.25rem;">${this.escapeHtml(log.message)}</div>` : ''}
                </div>
                <div style="display: flex; align-items: center; gap: 1rem;">
                    <span class="log-status log-status-${log.status}">${log.status === 'success' ? '成功' : '失败'}</span>
                    <span class="log-time">${this.formatTime(log.timestamp)}</span>
                </div>
            </div>
        `).join('');
        } catch (err) {
            console.error('Failed to load sync logs:', err);
        }
    }

    getLogTypeText(type) {
        const types = {
            upload: '上传',
            download: '下载',
            backup: '备份',
            restore: '恢复'
        };
        return types[type] || type;
    }

    formatTime(timestamp) {
        const now = Date.now();
        const diff = now - timestamp;
        const minute = 60 * 1000;
        const hour = 60 * minute;
        const day = 24 * hour;

        if (diff < minute) return '刚刚';
        if (diff < hour) return Math.floor(diff / minute) + '分钟前';
        if (diff < day) return Math.floor(diff / hour) + '小时前';

        const date = new Date(timestamp);
        return date.toLocaleString('zh-CN');
    }

    // ========== 文件管理器功能 ==========

    currentPath = '';

    async loadFiles(path = '') {
        this.currentPath = path;

        try {
            const data = await this.request(`/api/files?path=${encodeURIComponent(path)}`);
            this.renderFileList(data.items || []);
            this.updateBreadcrumb(path);
        } catch (err) {
            console.error('Failed to load files:', err);
            document.getElementById('file-items').innerHTML = '<p style="padding: 2rem; text-align: center; color: var(--accent-error);">加载文件失败</p>';
        }
    }

    renderFileList(items) {
        const container = document.getElementById('file-items');

        if (items.length === 0) {
            container.innerHTML = '<p style="padding: 2rem; text-align: center; color: var(--text-secondary);">此文件夹为空</p>';
            return;
        }

        // 排序：文件夹在前
        items.sort((a, b) => {
            if (a.isDirectory && !b.isDirectory) return -1;
            if (!a.isDirectory && b.isDirectory) return 1;
            return a.name.localeCompare(b.name);
        });

        container.innerHTML = items.map(item => `
        <div class="file-item">
            <div class="file-name" onclick="app.${item.isDirectory ? `loadFiles('${item.path}')` : `viewFile('${item.path}')`}">
                <span class="file-icon">${item.isDirectory ? '📁' : this.getFileIcon(item.name)}</span>
                <span>${item.name}</span>
            </div>
            <div class="file-size">${item.isDirectory ? '-' : this.formatFileSize(item.size)}</div>
            <div class="file-date">${this.formatDate(item.mtime)}</div>
            <div class="file-item-actions">
                ${!item.isDirectory ? `<button onclick="app.editFile('${item.path}')">编辑</button>` : ''}
                <button onclick="app.downloadFile('${item.path}')">下载</button>
                <button onclick="app.deleteFile('${item.path}', ${item.isDirectory})" style="color: var(--accent-error);">删除</button>
            </div>
        </div>
    `).join('');
    }

    getFileIcon(filename) {
        const ext = filename.split('.').pop().toLowerCase();
        const icons = {
            json: '📄',
            txt: '📝',
            log: '📋',
            js: '📜',
            css: '🎨',
            html: '🌐',
            md: '📖',
        };
        return icons[ext] || '📄';
    }

    updateBreadcrumb(path) {
        const parts = path ? path.split('/').filter(p => p) : [];
        const breadcrumb = document.getElementById('file-breadcrumb');

        let html = '<a href="#" onclick="app.loadFiles(\'\'); return false;">根目录</a>';

        let currentPath = '';
        parts.forEach((part, index) => {
            currentPath += (index > 0 ? '/' : '') + part;
            html += `<a href="#" onclick="app.loadFiles('${currentPath}'); return false;">${part}</a>`;
        });

        breadcrumb.innerHTML = html;
    }

    async createNewFile() {
        const filename = await showInput('创建文件', '请输入文件名：');
        if (!filename) return;

        const path = this.currentPath ? `${this.currentPath}/${filename}` : filename;

        try {
            await this.request('/api/files', {
                method: 'POST',
                body: JSON.stringify({ path, content: '', isDirectory: false })
            });
            this.loadFiles(this.currentPath);
            showSuccess('文件创建成功');
        } catch (err) {
            showError('创建文件失败: ' + err.message);
        }
    }

    async createNewFolder() {
        const foldername = await showInput('创建文件夹', '请输入文件夹名：');
        if (!foldername) return;

        const path = this.currentPath ? `${this.currentPath}/${foldername}` : foldername;

        try {
            await this.request('/api/files', {
                method: 'POST',
                body: JSON.stringify({ path, isDirectory: true })
            });
            this.loadFiles(this.currentPath);
            showSuccess('文件夹创建成功');
        } catch (err) {
            showError('创建文件夹失败: ' + err.message);
        }
    }

    async editFile(filePath) {
        // 简单的编辑：使用 showInput
        const newContent = await showInput('编辑文件', '编辑文件内容（简易编辑器）：\n\n提示：输入新内容后点击确定', { defaultValue: '' });
        if (newContent === null) return;

        try {
            await this.request('/api/files', {
                method: 'PUT',
                body: JSON.stringify({ path: filePath, content: newContent })
            });
            showSuccess('保存成功！');
        } catch (err) {
            showError('保存失败: ' + err.message);
        }
    }

    viewFile(filePath) {
        showInfo('文件查看功能：' + filePath + '\n\n可以通过下载按钮下载文件后查看');
    }

    async downloadFile(filePath) {
        const url = `/api/files/download?path=${encodeURIComponent(filePath)}`;
        const a = document.createElement('a');
        a.href = url;
        a.download = filePath.split('/').pop();
        a.click();
    }

    async deleteFile(filePath, isDirectory) {
        const type = isDirectory ? '文件夹' : '文件';
        if (!(await showSelect('删除文件', `确定要删除${type} "${filePath}" 吗？\n\n${isDirectory ? '⚠️ 文件夹内的所有内容也会被删除！' : ''}`, { danger: true }))) return;

        try {
            await this.request('/api/files', {
                method: 'DELETE',
                body: JSON.stringify({ path: filePath })
            });
            this.loadFiles(this.currentPath);
            showSuccess('删除成功');
        } catch (err) {
            showError('删除失败: ' + err.message);
        }
    }

    formatFileSize(bytes) {
        if (bytes < 1024) return bytes + ' B';
        if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
        return (bytes / 1024 / 1024).toFixed(1) + ' MB';
    }

    formatDate(timestamp) {
        const date = new Date(timestamp);
        return date.toLocaleString('zh-CN');
    }

    formatUptime(seconds) {
        const d = Math.floor(seconds / (3600 * 24));
        const h = Math.floor((seconds % (3600 * 24)) / 3600);
        const m = Math.floor((seconds % 3600) / 60);

        const parts = [];
        if (d > 0) parts.push(`${d}d`);
        if (h > 0) parts.push(`${h}h`);
        if (m > 0) parts.push(`${m}m`);
        if (parts.length === 0) parts.push('0m');

        return parts.join(' ');
    }

    // ========== 初始化事件绑定 ==========

    bindWebDAVEvents() {
        document.getElementById('test-webdav-btn')?.addEventListener('click', () => this.testWebDAV());
        document.getElementById('backup-webdav-btn')?.addEventListener('click', () => this.backupToWebDAV());
        document.getElementById('restore-webdav-btn')?.addEventListener('click', () => this.restoreFromWebDAV());
        document.getElementById('sync-files-btn')?.addEventListener('click', () => this.syncFilesToWebDAV());
        document.getElementById('refresh-sync-logs-btn')?.addEventListener('click', () => this.loadSyncLogs());
        document.getElementById('test-proxy-btn')?.addEventListener('click', () => this.testProxy());
        // 细分代理：各分类地址旁的「测试」按钮，测的是该分类自己的地址
        document.querySelectorAll('.test-proxy-btn-cat')?.forEach(btn => {
            btn.addEventListener('click', () => {
                const target = btn.getAttribute('data-target');
                const input = document.querySelector(`input[name="${target}"]`);
                this.testProxy(input ? input.value : '');
            });
        });
        // 代理地址框按需显示
        const cfgForm = document.getElementById('config-form');
        cfgForm?.elements['proxy.all.enabled']?.addEventListener('change', () => this.updateProxyFieldsVisibility());
        ['music', 'customSource', 'app'].forEach(cat => {
            cfgForm?.elements[`proxy.${cat}.mode`]?.addEventListener('change', () => this.updateProxyFieldsVisibility());
        });

        // [新增] 本地备份/还原事件绑定
        document.getElementById('backup-local-btn')?.addEventListener('click', () => this.downloadLocalBackup());
        document.getElementById('restore-local-btn')?.addEventListener('click', () => document.getElementById('local-backup-input').click());
        document.getElementById('local-backup-input')?.addEventListener('change', (e) => this.handleLocalRestore(e));

        // [新增] 进度卡片主动关闭/隐藏按钮
        document.getElementById('btn-close-progress')?.addEventListener('click', () => this.showProgress(false));

        this.initSSE();
    }

    bindFileManagerEvents() {
        document.getElementById('new-file-btn')?.addEventListener('click', () => this.createNewFile());
        document.getElementById('new-folder-btn')?.addEventListener('click', () => this.createNewFolder());
        document.getElementById('refresh-files-btn')?.addEventListener('click', () => this.loadFiles(this.currentPath));
    }

    switchBackupTab(tab) {
        this.currentBackupTab = tab;
        const configBtn = document.getElementById('tab-btn-config-backup');
        const snapshotBtn = document.getElementById('tab-btn-snapshot-backup');
        const configPane = document.getElementById('backup-pane-config');
        const snapshotPane = document.getElementById('backup-pane-snapshot');

        if (tab === 'snapshot') {
            snapshotBtn?.classList.add('active');
            configBtn?.classList.remove('active');
            snapshotPane?.classList.add('active');
            configPane?.classList.remove('active');
            this.loadSnapshots();
        } else {
            configBtn?.classList.add('active');
            snapshotBtn?.classList.remove('active');
            configPane?.classList.add('active');
            snapshotPane?.classList.remove('active');
            this.loadConfigBackups();
        }
    }

    async loadConfigBackups() {
        const container = document.getElementById('config-backups-list');
        if (!container) return;

        container.classList.add('content-loading');

        try {
            const data = await this.request('/api/config/backups');
            const list = data.list || [];

            // 更新状态卡片与徽标
            const statusDot = document.getElementById('config-backup-status-dot');
            const modeBadge = document.getElementById('config-backup-mode-badge');
            const retentionText = document.getElementById('config-backup-retention-text');
            const dirText = document.getElementById('config-backup-dir-text');

            if (data.autoBackupEnabled) {
                statusDot?.classList.add('dot-active');
                if (modeBadge) {
                    modeBadge.innerHTML = '<span class="badge-dot dot-emerald"></span><span>已开启 (每日自动)</span>';
                }
            } else {
                statusDot?.classList.remove('dot-active');
                if (modeBadge) {
                    modeBadge.innerHTML = '<span class="badge-dot dot-red"></span><span>已停用</span>';
                }
            }

            if (retentionText) {
                retentionText.textContent = `${data.retentionDays || 7} 天`;
            }
            if (dirText) {
                dirText.textContent = data.backupDir || 'backups';
                dirText.title = data.backupDir || 'backups';
            }

            if (!list.length) {
                container.innerHTML = '<div style="padding: 2.5rem; text-align: center; color: var(--text-secondary);">暂无系统配置备份文件。可点击上方【立即备份配置】手动创建第一份备份。</div>';
                container.classList.remove('content-loading');
                return;
            }

            container.innerHTML = list.map(item => {
                const isManual = item.type === 'manual';
                const typeTag = isManual
                    ? '<span class="backup-type-tag tag-manual"><span class="badge-dot dot-purple" style="width:6px;height:6px;"></span>手动备份</span>'
                    : '<span class="backup-type-tag tag-auto"><span class="badge-dot dot-blue" style="width:6px;height:6px;"></span>每日自动</span>';

                return `
                <div class="snapshot-row">
                    <div class="col-time">${new Date(item.time).toLocaleString()}</div>
                    <div class="col-id" title="${item.name}">
                        <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
                            <span style="font-family:monospace; font-weight:600;">${item.name}</span>
                            ${typeTag}
                        </div>
                    </div>
                    <div class="col-size">${this.formatFileSize(item.size)}</div>
                    <div class="col-actions snapshot-actions">
                        <button class="btn-download" onclick="app.downloadConfigBackup('${item.name}')" title="下载此配置备份文件到电脑">
                            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2">
                                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
                                <polyline points="7 10 12 15 17 10"></polyline>
                                <line x1="12" y1="15" x2="12" y2="3"></line>
                            </svg>
                            下载
                        </button>
                        <button class="btn-restore" onclick="app.restoreConfigBackup('${item.name}')" title="恢复此配置并热重载">
                            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2">
                                <polyline points="1 4 1 10 7 10"></polyline>
                                <path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"></path>
                            </svg>
                            恢复
                        </button>
                        <button class="btn-delete" onclick="app.deleteConfigBackup('${item.name}')" title="删除此备份文件">
                            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2">
                                <polyline points="3 6 5 6 21 6"></polyline>
                                <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
                            </svg>
                            删除
                        </button>
                    </div>
                </div>
                `;
            }).join('');

            container.classList.remove('content-loading');
            container.classList.add('fade-in');
            setTimeout(() => container.classList.remove('fade-in'), 400);

        } catch (err) {
            console.error(err);
            showError('加载配置备份列表失败: ' + err.message);
            container.classList.remove('content-loading');
        }
    }

    async backupConfigNow() {
        const btn = document.getElementById('btn-backup-config-now');
        if (btn) btn.disabled = true;

        try {
            const res = await this.request('/api/config/backup-now', { method: 'POST' });
            if (res.success) {
                showSuccess(`✅ 备份创建成功：${res.filename}`);
                this.loadConfigBackups();
            } else {
                showError('创建备份失败: ' + (res.error || '未知错误'));
            }
        } catch (err) {
            showError('创建备份请求失败: ' + err.message);
        } finally {
            if (btn) btn.disabled = false;
        }
    }

    downloadConfigBackup(filename) {
        if (!filename) return;
        const url = `/api/config/backups/download?file=${encodeURIComponent(filename)}&auth=${encodeURIComponent(this.password)}`;
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        a.click();
    }

    async deleteConfigBackup(filename) {
        if (!filename) return;
        if (!(await showSelect('删除配置备份', `确定要删除备份文件 ${filename} 吗？\n\n删除后不可恢复。`, { danger: true }))) return;

        try {
            const res = await this.request(`/api/config/backups/${encodeURIComponent(filename)}`, { method: 'DELETE' });
            if (res.success) {
                showSuccess(`已成功删除备份 ${filename}`);
                this.loadConfigBackups();
            } else {
                showError('删除失败: ' + (res.error || '未知错误'));
            }
        } catch (err) {
            showError('删除请求失败: ' + err.message);
        }
    }

    async restoreConfigBackup(filename) {
        if (!filename) return;
        if (!(await showSelect('恢复配置文件', `警告：确定要从备份 ${filename} 还原系统配置吗？\n\n1. 系统将自动为当前配置额外创建一份安全备份以防失误。\n2. 还原后将立即热重载配置生效。\n\n确定要继续恢复吗？`, { danger: true }))) {
            return;
        }

        try {
            const res = await this.request('/api/config/backups/restore', {
                method: 'POST',
                body: JSON.stringify({ fileName: filename })
            });
            if (res.success) {
                showSuccess(res.message || '✅ 配置已成功恢复并热加载！');
                this.loadConfigBackups();
                this.loadConfig(); // 刷新配置视图中的表单值
            } else {
                showError('恢复失败: ' + (res.error || '未知错误'));
            }
        } catch (err) {
            showError('恢复请求失败: ' + err.message);
        }
    }

    async loadSnapshots() {
        const username = document.getElementById('snapshot-user-select')?.value;
        const container = document.getElementById('snapshots-list');

        if (!username) {
            this.renderUserSelectionGrid('snapshot');
            return;
        }

        // 添加加载状态
        container.classList.add('content-loading');

        try {
            // 添加 user 参数
            const list = await this.request(`/api/data/snapshots?user=${encodeURIComponent(username)}`);

            if (!list.length) {
                container.innerHTML = '<div style="padding: 2rem; text-align: center; color: var(--text-secondary);">暂无快照</div>';
                container.classList.remove('content-loading');
                return;
            }

            container.innerHTML = list.map(item => `
            <div class="snapshot-row">
                <div class="col-time">${new Date(item.time).toLocaleString()}</div>
                <div class="col-id" title="${item.id}">snapshot_${item.id}</div>
                <div class="col-size">${this.formatFileSize(item.size)}</div>
                <div class="col-actions snapshot-actions">
                    <button class="btn-download" onclick="app.downloadSnapshot('${item.id}')">
                        <!-- 下载图标 -->
                        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
                            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
                            <polyline points="7 10 12 15 17 10"></polyline>
                            <line x1="12" y1="15" x2="12" y2="3"></line>
                        </svg>
                        下载备份
                    </button>
                    <button class="btn-restore" onclick="app.restoreSnapshot('${item.id}')">
                        <!-- 恢复图标 -->
                        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
                            <polyline points="1 4 1 10 7 10"></polyline>
                            <path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"></path>
                        </svg>
                        回滚
                    </button>
                    <!-- [新增] 删除按钮 -->
                    <button class="btn-delete" onclick="app.deleteSnapshot('${item.id}')">
                        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
                            <polyline points="3 6 5 6 21 6"></polyline>
                            <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
                        </svg>
                        删除
                    </button>
                </div>
            </div>
        `).join('');

            // 移除加载状态并添加淡入动画
            container.classList.remove('content-loading');
            container.classList.add('fade-in');

            // 动画完成后移除类
            setTimeout(() => {
                container.classList.remove('fade-in');
            }, 400);

        } catch (err) {
            console.error(err);
            showError('加载快照列表失败: ' + err.message);
            container.classList.remove('content-loading');
        }
    }
    triggerUploadSnapshot() {
        const username = document.getElementById('snapshot-user-select')?.value;
        if (!username) {
            showInfo('请先选择用户');
            return;
        }
        document.getElementById('snapshot-upload-input').click();
    }

    // [新增] 处理快照上传
    async handleSnapshotUpload(event) {
        const file = event.target.files[0];
        if (!file) return;

        const username = document.getElementById('snapshot-user-select')?.value;
        if (!username) return;

        // 重置 input，允许重复上传同名文件
        event.target.value = '';

        try {
            const content = await file.text();
            // 使用文件最后修改时间
            const time = file.lastModified;
            const filename = file.name;

            const response = await fetch(`/api/data/upload-snapshot?user=${encodeURIComponent(username)}&time=${time}&filename=${encodeURIComponent(filename)}`, {
                method: 'POST',
                headers: {
                    'X-Frontend-Auth': this.password
                },
                body: content
            });

            if (!response.ok) {
                const text = await response.text();
                throw new Error(text || 'Upload failed');
            }

            showSuccess('上传成功');
            this.loadSnapshots();
        } catch (err) {
            console.error(err);
            showError('上传失败: ' + err.message);
        }
    }

    // [新增] 删除快照
    async deleteSnapshot(id) {
        if (!(await showSelect('删除快照', '确定要删除这个快照吗？', { danger: true }))) return;

        const username = document.getElementById('snapshot-user-select')?.value;
        if (!username) return;

        try {
            const response = await fetch(`/api/data/delete-snapshot?user=${encodeURIComponent(username)}`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-Frontend-Auth': this.password
                },
                body: JSON.stringify({ id })
            });

            if (!response.ok) {
                const text = await response.text();
                throw new Error(text || 'Delete failed');
            }

            this.loadSnapshots();
            showSuccess('删除成功');
        } catch (err) {
            console.error(err);
            showError('删除失败: ' + err.message);
        }
    }
    async downloadSnapshot(id) {
        const username = document.getElementById('snapshot-user-select')?.value;
        if (!username) {
            showInfo('请先选择用户');
            return;
        }

        try {
            // 添加 user 参数
            const data = await this.request(`/api/data/snapshot?id=${id}&user=${encodeURIComponent(username)}`);

            // 转换为 LX Music 备份格式
            const defaultList = { id: 'default', name: 'list__name_default' };
            const loveList = { id: 'love', name: 'list__name_love' };

            const backupData = {
                type: 'playList_v2',
                data: [
                    { ...defaultList, list: data.defaultList || [] },
                    { ...loveList, list: data.loveList || [] },
                    ...(data.userList || []),
                ],
            };

            const blob = new Blob([JSON.stringify(backupData, null, 2)], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = `lx_backup_${username}_${id.substring(0, 8)}.json`;
            a.click();
            URL.revokeObjectURL(url);
        } catch (err) {
            console.error(err);
            showError('导出快照失败: ' + err.message);
        }
    }

    // [新增] 本地备份下载
    async downloadLocalBackup() {
        if (!(await showSelect('本地备份', '确定要创建并下载本地全量 ZIP 备份吗？\n\n数据将被打包压缩为 ZIP 文件并由浏览器直接下载。'))) return;

        this.showProgress(true, '本地 ZIP 备份下载', '正在打包服务器数据，请稍候...');
        this.setTaskStep(1);
        this.updateProgress(10, '正在准备打包环境...', '');

        try {
            // 直接通过 URL 下载，后端会处理 ZIP 创建并流式传输
            const url = `/api/backup/download?auth=${encodeURIComponent(this.password)}`;
            const a = document.createElement('a');
            a.href = url;
            const dateStr = new Date().toISOString().split('T')[0];
            a.download = `lx-sync-backup-local-${dateStr}.zip`;
            a.click();

            this.setTaskStep(3);
            this.updateProgress(60, '正在生成并下载 ZIP 压缩包...', '');
            setTimeout(() => {
                this.setTaskStep(4);
                this.updateProgress(100, '✅ 本地备份已发送到浏览器下载！', '');
                setTimeout(() => this.showProgress(false), 3000);
            }, 1200);
        } catch (err) {
            this.updateProgress(0, `❌ 下载失败: ${err.message}`, '');
            showError('下载本地备份失败: ' + err.message);
            setTimeout(() => this.showProgress(false), 4000);
        }
    }

    // [新增] 本地备份还原处理
    async handleLocalRestore(event) {
        const file = event.target.files[0];
        if (!file) return;

        if (!(await showSelect('还原数据', '确定要从上传的 ZIP 文件还原数据吗？\n\n⚠️ 警告：这将覆盖当前的服务器所有数据！\n强烈建议在还原前先手动下载一个本地备份。操作不可撤销。', { danger: true }))) {
            event.target.value = '';
            return;
        }

        const formData = new FormData();
        formData.append('backup', file);

        // 创建临时加载提示
        const loadingOverlay = document.createElement('div');
        loadingOverlay.className = 'overlay';
        loadingOverlay.style.background = 'rgba(0,0,0,0.8)';
        loadingOverlay.innerHTML = `
            <div class="login-box glass" style="padding: 3rem;">
                <div class="status-dot" style="margin: 0 auto 1.5rem; width: 12px; height: 12px;"></div>
                <h2>正在还原数据...</h2>
                <p style="color: var(--text-secondary); margin-top: 1rem;">正在解压并恢复文件，请勿关闭或刷新页面。</p>
            </div>
        `;
        document.body.appendChild(loadingOverlay);

        try {
            const response = await fetch('/api/backup/upload', {
                method: 'POST',
                headers: {
                    'X-Frontend-Auth': this.password
                },
                body: formData
            });

            if (!response.ok) {
                const text = await response.text();
                throw new Error(text || 'Restore failed');
            }

            const result = await response.json();
            showSuccess('🎉 还原成功！数据已更新，页面将立即刷新以加载最新配置。');
            setTimeout(() => window.location.reload(), 1500);
        } catch (err) {
            console.error(err);
            showError('本地还原失败: ' + err.message);
            loadingOverlay.remove();
        } finally {
            event.target.value = '';
        }
    }

    async restoreSnapshot(id) {
        const username = document.getElementById('snapshot-user-select')?.value;
        if (!username) {
            showInfo('请先选择用户');
            return;
        }

        if (!(await showSelect('回滚快照', '警告：此操作将把服务器数据回滚到选定的快照状态！\n\n1. 当前所有未保存的更改将丢失。\n2. 所有客户端的同步状态将被重置。\n3. 客户端连接后，请务必选择【远程覆盖本地】以获取回滚后的数据。\n\n确定要继续吗？', { danger: true }))) {
            return;
        }

        try {
            // 添加 user 参数
            await this.request(`/api/data/restore-snapshot?user=${encodeURIComponent(username)}`, {
                method: 'POST',
                body: JSON.stringify({ id })
            });
            showSuccess('回滚成功！请重启客户端或重新连接同步服务。');
            this.loadDashboard(); // 刷新数据概览
        } catch (err) {
            showError('回滚失败: ' + err.message);
        }
    }
    async restartServer() {
        if (!(await showSelect('重启服务器', '确定要重启服务器吗？\n\n重启后所有连接的客户端将断开，大约需要几秒钟时间。', { danger: true }))) {
            return;
        }

        try {
            const result = await this.request('/api/restart', { method: 'POST' })
            if (result.success) {
                showSuccess('服务器正在重启，请稍候...\n\n页面将在 5 秒后自动刷新。');
                // 5秒后刷新页面
                setTimeout(() => {
                    window.location.reload()
                }, 5000)
            } else {
                showError('重启失败: ' + (result.message || '未知错误'))
            }
        } catch (err) {
            showError('重启请求失败: ' + err.message)
        }
    }

    checkWebDAVConfig(isConfigured) {
        const cloudGroup = document.getElementById('webdav-cloud-group');
        const guideCard = document.getElementById('webdav-config-guide');
        const statusSection = document.getElementById('webdav-status-section');
        const logsSection = document.getElementById('webdav-logs-section');

        if (isConfigured) {
            cloudGroup?.classList.remove('hidden');
            guideCard?.classList.add('hidden');
            statusSection?.classList.remove('hidden');
            logsSection?.classList.remove('hidden');
        } else {
            cloudGroup?.classList.add('hidden');
            guideCard?.classList.remove('hidden');
            statusSection?.classList.add('hidden');
            logsSection?.classList.add('hidden');
        }
    }

    jumpToWebDAVConfig() {
        this.switchView('config').then(() => {
            setTimeout(() => {
                const target = document.getElementById('config-card-webdav');
                if (target) {
                    target.scrollIntoView({ behavior: 'smooth', block: 'center' });
                    target.style.outline = '2px solid var(--accent-primary)';
                    target.style.outlineOffset = '4px';
                    setTimeout(() => {
                        target.style.outline = 'none';
                    }, 2000);
                }
            }, 300);
        });
    }

    openWebdavUsageModal() {
        const modal = document.getElementById('webdav-usage-modal');
        if (modal) {
            modal.classList.remove('hidden');
        }
    }

    closeWebdavUsageModal() {
        const modal = document.getElementById('webdav-usage-modal');
        if (modal) {
            modal.classList.add('hidden');
        }
    }

    // ============================================================
    // 平台账号：用自己的会员账号听各平台歌曲
    // 数据来自 /api/music/accounts（后端按 PLATFORMS 返回，新增平台无需改这里）
    // ============================================================

    async refreshMusicAccounts() {
        const listEl = document.getElementById('music-accounts-list');
        if (!listEl) return;
        listEl.innerHTML = '<div class="music-acc-loading">正在加载平台账号状态…</div>';

        try {
            const res = await this.request('/api/music/accounts');
            const data = (res && res.data) || {};
            this._qqAppSession = data.qqAppSession || null;
            if (data.playbackReport) this._playbackReport = data.playbackReport;
            const enabledEl = document.getElementById('music-acc-enabled');
            const priorityEl = document.getElementById('music-acc-priority');
            const timeoutEl = document.getElementById('music-acc-timeout');
            if (enabledEl) enabledEl.checked = !!data.enabled;
            if (priorityEl) priorityEl.checked = data.priority !== false;
            if (timeoutEl) timeoutEl.value = data.timeoutMs || 15000;

            const pathEl = document.getElementById('music-acc-store-path');
            if (pathEl && data.storePath) {
                pathEl.textContent = `账号以加密形式存于：${data.storePath}（不写入 config.js，不会随配置备份或 WebDAV 上云）`;
            }

            // 缓存一份，折叠/展开时直接重渲染，不必再打一次接口（多号列表展开很频繁）
            this._lastMusicAccounts = { accounts: data.accounts || [], health: data.health || null };
            this._lastAccountData = data;
            if (data.neteaseBenefits) this._wyBenefits = data.neteaseBenefits;
            // 播放上报配置（总闸 + 分平台开关）随列表一起带下来，渲染时直接内联进 wy 卡片
            this._playbackReport = data.playbackReport || {};
            // 酷我免费畅听：配置 + 今日账本（只读；详细三本账状态在 loadKuwoFreeMode）
            this._kwFreeMode = data.kwFreeMode || {};
            this._kwFreeModeReport = data.kwFreeModeReport || {};
            // 咪咕 AI豆兑换：配置 + 攒豆状态
            this._mgAiBean = data.mgAiBean || {};
            this._kgCheckIn = data.kgCheckIn || {};
            this._kgCheckInState = data.kgCheckInState || {};
            this._mgAiBeanState = data.mgAiBeanState || {};
            this._mgDailyTask = data.mgDailyTask || {};
            this._kgH5Claim = data.kgH5Claim || {};
            this._kgRedCard = data.kgRedCard || {};
            this._kgRedCardState = data.kgRedCardState || {};
            this._mgDailyTask.mgPipe = data.mgPipe || null;
            this.renderMusicAccounts(data.accounts || [], data.health || null);
            this.fillMusicAccountCheckSchedule(data.healthCheck || null);
            void this.renderMusicAccountPerms(data.allowedUsers || []);
            // QQ / 酷我账号行悬停气泡：与概念版 / 网易云 / 酷狗 / 咪咕同口径，按各自真实状态回填
            this.renderTxAccountTips();
            this.renderKwAccountTips();
            void this.loadKuwoFreeMode();
            void this.loadMiguAiBean();
            void this.loadQishuiSignerStatus();
            void this.loadQishuiProxyStatus();
            this.renderKgStdAccountTips();
        } catch (e) {
            listEl.innerHTML = `<div class="music-acc-loading">加载失败：${this.escapeHtml(e.message || String(e))}</div>`;
        }
    }

    /** 读取汽水签名器状态（没配置也不报错，只是提示） */
    async loadQishuiSignerStatus() {
        const input = document.getElementById('qishui-signer-url');
        const statusEl = document.getElementById('qishui-signer-status');
        if (!input || !statusEl) return;
        try {
            const res = await this.request('/api/music/prefetch/signer');
            const d = (res && res.data) || {};
            if (document.activeElement !== input) input.value = d.url || '';
            if (!d.configured) {
                statusEl.textContent = '未配置（受限曲只能试听）';
                statusEl.style.color = '';
            } else if (d.online) {
                statusEl.textContent = '在线' + (d.source === 'env' ? '（环境变量）' : '');
                statusEl.style.color = '#10b981';
            } else {
                statusEl.textContent = '不可达：' + (d.message || '连接失败');
                statusEl.style.color = '#f59e0b';
            }
        } catch (e) {
            statusEl.textContent = '状态读取失败';
        }
        void this.loadQishuiPrefetchHint();
    }

    /** 待补清单 + 自动补传状态（签名器在线且清单非空时，后台每几分钟自己补 3 首） */
    async loadQishuiPrefetchHint() {
        const hintEl = document.getElementById('qishui-prefetch-hint');
        const actionsEl = document.getElementById('qishui-prefetch-actions');
        if (!hintEl) return;
        try {
            const res = await this.request('/api/music/prefetch/status');
            const d = (res && res.data) || {};
            const pending = d.pending || {};
            const count = pending.count || 0;
            const exhausted = pending.exhausted || 0;
            const maxTries = pending.maxTries || 5;
            const auto = d.auto || {};
            const mins = Math.round((auto.intervalMs || 180000) / 60000);
            if (actionsEl) actionsEl.style.display = count > 0 ? 'flex' : 'none';
            if (!count) {
                hintEl.textContent = auto.enabled
                    ? `待补清单为空。自动补传已开启（每 ${mins} 分钟检查一次，无需手动点）`
                    : '待补清单为空';
                hintEl.style.color = '';
                return;
            }
            // 全部到顶：自动补传已经停了，必须告诉用户「停在哪、要点哪里」，否则会以为还在后台补
            if (exhausted >= count) {
                hintEl.textContent = `待补 ${count} 首都已失败 ${maxTries} 次以上，自动补传已暂停（多为已下架或仅客户端可播）。可点「重试全部」再给一次机会，或「清空清单」放弃`;
                hintEl.style.color = '#ef4444';
                return;
            }
            let why = '';
            if (!auto.enabled) why = '自动补传未开启'
            else if (d.running || auto.lastSkip === 'already-running') why = '正在补传中'
            else if (auto.lastSkip === 'signer-offline') why = '等签名器上线'
            else if (auto.lastSkip === 'signer-not-configured') why = '等填签名器地址'
            else if (auto.lastSkip === 'all-exhausted') why = `剩余 ${count - exhausted} 首可补`
            else if (auto.lastSkip === 'disabled-by-config') why = '已在配置里关闭自动补传'
            else why = `每 ${mins} 分钟自动补 3 首`
            const exhaustedNote = exhausted > 0 ? `，其中 ${exhausted} 首已放弃` : '';
            hintEl.textContent = `待补 ${count} 首${exhaustedNote}（受限曲，补进缓存后即以整曲播放）：${why}`;
            hintEl.style.color = '#f59e0b'
        } catch (e) {
            hintEl.textContent = '';
            if (actionsEl) actionsEl.style.display = 'none';
        }
    }

    /** 「重试全部」：失败次数清零后再补一轮（限 5 首，避免一次占住签名器太久） */
    async retryQishuiPrefetch() {
        try {
            const res = await this.request('/api/music/prefetch/flush', {
                method: 'POST',
                body: JSON.stringify({ retryExhausted: true, limit: 5 }),
            });
            const d = (res && res.data) || {};
            if (d.started) {
                this.toast && this.toast(d.message || '已开始重试', 'success');
            } else {
                this.toast && this.toast(d.message || '重试未启动', 'error');
            }
        } catch (e) {
            this.toast && this.toast('重试失败：' + (e.message || e), 'error');
        }
        void this.loadQishuiPrefetchHint();
    }

    /** 「清空清单」：二次确认后放弃这些曲子（只是不再补，已缓存的不受影响） */
    async clearQishuiPrefetch() {
        const ok = typeof window.confirm === 'function'
            ? window.confirm('清空待补清单？这些曲子不会被删除，只是不再自动补传。')
            : true;
        if (!ok) return;
        try {
            const res = await this.request('/api/music/prefetch/clear', { method: 'POST' });
            const d = (res && res.data) || {};
            this.toast && this.toast(`已清空 ${d.removed || 0} 首`, 'success');
        } catch (e) {
            this.toast && this.toast('清空失败：' + (e.message || e), 'error');
        }
        void this.loadQishuiPrefetchHint();
    }

    /** 读取取链代理状态（没配置也不报错，只是提示） */
    async loadQishuiProxyStatus() {
        const input = document.getElementById('qishui-proxy-url');
        const statusEl = document.getElementById('qishui-proxy-status');
        if (!input || !statusEl) return;
        try {
            const res = await this.request('/api/music/prefetch/proxy');
            const d = (res && res.data) || {};
            if (document.activeElement !== input) input.value = d.url || '';
            if (!d.configured) {
                statusEl.textContent = '未配置（受限曲只能试听）';
                statusEl.style.color = '';
            } else if (d.online) {
                statusEl.textContent = '在线' + (d.source === 'env' ? '（环境变量）' : '');
                statusEl.style.color = '#10b981';
            } else {
                statusEl.textContent = '不可达：' + (d.message || '连接失败');
                statusEl.style.color = '#f59e0b';
            }
        } catch (e) {
            statusEl.textContent = '状态未知';
            statusEl.style.color = '';
        }
    }

    /** 保存并立即探测取链代理 */
    async saveQishuiProxy() {
        const input = document.getElementById('qishui-proxy-url');
        const statusEl = document.getElementById('qishui-proxy-status');
        const url = (input && input.value || '').trim();
        if (statusEl) { statusEl.textContent = '测试中…'; statusEl.style.color = ''; }
        try {
            const res = await this.request('/api/music/prefetch/proxy', {
                method: 'POST',
                body: JSON.stringify({ url }),
            });
            const d = (res && res.data) || {};
            if (!url) {
                if (statusEl) statusEl.textContent = '已清空（不再使用取链代理）';
                this.toast && this.toast('已清空取链代理地址');
                return;
            }
            if (d.online) {
                if (statusEl) { statusEl.textContent = '在线，已生效'; statusEl.style.color = '#10b981'; }
                this.toast && this.toast('取链代理连接成功，汽水受限曲可播整曲');
            } else {
                if (statusEl) { statusEl.textContent = '不可达：' + (d.message || ''); statusEl.style.color = '#f59e0b'; }
                this.toast && this.toast('取链代理不可达：' + (d.message || ''), 'error');
            }
        } catch (e) {
            if (statusEl) { statusEl.textContent = '保存失败：' + (e.message || e); statusEl.style.color = '#ef4444'; }
        }
    }

    /** 保存并立即探测签名器 */
    async saveQishuiSigner() {
        const input = document.getElementById('qishui-signer-url');
        const statusEl = document.getElementById('qishui-signer-status');
        const url = (input && input.value || '').trim();
        if (statusEl) { statusEl.textContent = '测试中…'; statusEl.style.color = ''; }
        try {
            const res = await this.request('/api/music/prefetch/signer', {
                method: 'POST',
                body: JSON.stringify({ url }),
            });
            const d = (res && res.data) || {};
            if (!url) {
                if (statusEl) statusEl.textContent = '已清空（不再使用签名器）';
                this.toast && this.toast('已清空签名器地址');
                return;
            }
            if (d.online) {
                if (statusEl) { statusEl.textContent = '在线，已生效'; statusEl.style.color = '#10b981'; }
                this.toast && this.toast('签名器连接成功，汽水现在可播整曲');
                void this.loadQishuiPrefetchHint();
            } else {
                if (statusEl) { statusEl.textContent = '不可达：' + (d.message || ''); statusEl.style.color = '#f59e0b'; }
                this.toast && this.toast('签名器不可达：' + (d.message || ''), 'error');
            }
        } catch (e) {
            if (statusEl) { statusEl.textContent = '保存失败：' + (e.message || e); statusEl.style.color = '#ef4444'; }
        }
    }

    renderMusicAccounts(accounts, health) {
        const listEl = document.getElementById('music-accounts-list');
        if (!listEl) return;

        // 「听歌上报」总闸：独立成全局卡，放在账号网格最上方（grid-column 跨整行），
        // 不再塞在网易云账号卡里。分平台开关分别归到各自平台卡片：
        // 网易云开关在 wy 卡、酷狗概念版开关在 kglite 卡。
        // 只给「已接通上报」的平台开口子，见 playbackReport.ts 的 PLAYBACK_REPORT_SOURCES。
        const prCfg = this._playbackReport || {};
        const prOpen = !!this._prOpen;
        const prEnabled = prCfg.enabled !== false;
        const prSummary = this._playbackReportSummaryText(prCfg);
        const prSrc = (prCfg.sources && typeof prCfg.sources === 'object') ? prCfg.sources : {};
        const prChips = [['wy', '网易云'], ['kglite', '概念版'], ['mg', '咪咕'], ['tx', 'QQ'], ['kg', '酷狗'], ['kw', '酷我']].map(([k, label]) => {
            const on = prEnabled && (k === 'wy' ? prSrc.wy !== false : prSrc[k] === true);
            return `<span class="music-acc-pr-chip${on ? '' : ' off'}">${label}</span>`;
        }).join('');
        const playbackReportGlobalCard = `<div class="music-acc-item music-acc-global-card" data-platform="global-playback-report">
            <div class="music-acc-section">
                <div class="music-acc-section-title" style="gap:10px;flex-wrap:wrap;">
                    <span style="font-weight:600;">听歌上报总闸</span>
                    ${prChips}
                    <span class="music-acc-section-sub" id="wy-playback-summary">${prSummary} · 满 30s 上报 · 同曲冷却 30 分钟</span>
                    <button type="button" class="music-acc-subtoggle" id="wy-playback-toggle"
                        onclick="app.toggleNeteasePlaybackReport()">${prOpen ? '收起 ▴' : '设置 ▾'}</button>
                </div>
                <div class="music-acc-auto-body" id="wy-playback-body"${prOpen ? '' : ' style="display:none;"'}>
                    <div class="music-acc-auto-grid">
                        <label class="music-acc-auto-field music-acc-auto-field--switch"
                            title="总闸：默认开；关掉后任何平台都不会把你的播放报给平台">
                            <input type="checkbox" id="wy-playback-enabled" ${prEnabled ? 'checked' : ''}
                                onchange="app.saveNeteasePlaybackReport()"> 启用听歌上报
                        </label>
                    </div>
                    <div class="music-acc-auto-tip">总闸控制所有平台的上报；具体报给哪几家，在下方对应平台卡片的「设置」抽屉里单独开关。你自己正常听歌、且这次取链走的是对应平台的账号时，播放器会把真实已播秒数（至少 30 秒）报给服务端，服务端用账号凭据告诉平台「听过这首」。同歌 30 分钟内不重复、单账号每天最多 200 次；走自定义音源或试听片段的播放不报。</div>
                </div>
                <div class="music-acc-auto-tip" id="wy-playback-state"></div>
                <div class="music-acc-auto-tip" id="wy-playback-events"></div>
            </div>
        </div>`;

        if (!accounts.length) {
            listEl.innerHTML = playbackReportGlobalCard + '<div class="music-acc-loading">后端未返回任何平台</div>';
            return;
        }

        // 汇总条（2026-10-30 改版）：原来悬浮在卡片列表**上方**、不说平台名，
        // 出现/消失时整列卡片上下位移，误点过相邻卡片的「清除」（酷狗概念版账号被连带的教训）。
        // 现在改为：① 点名问题平台；② 放到列表**底部**，不再影响上方卡片位置。
        const buckets = {};
        for (const a of accounts) {
            if (!a.configured || !a.health || a.health === 'ok') continue;
            (buckets[a.health] = buckets[a.health] || []).push(a.name);
        }
        const healthLabel = { expired: 'Cookie 已失效', stale: '超过 7 天未复查', structural: 'Cookie 待确认（字段对不上或服务端未识别登录态）', unchecked: '尚未校验' };
        const healthParts = Object.entries(buckets)
            .sort((x, y) => (x[0] === 'expired' ? -1 : y[0] === 'expired' ? 1 : 0))
            .map(([k, names]) => `${names.join('、')} 的${healthLabel[k] || k}`);
        const banner = healthParts.length
            ? `<div class="music-acc-banner">
                   <span>${this.escapeHtml(healthParts.join('；'))}，高音质会退回试听或匿名通道</span>
                   <button type="button" class="btn-secondary" onclick="app.checkAllMusicAccounts()">立即复查</button>
               </div>`
            : '';

        listEl.innerHTML = playbackReportGlobalCard + accounts.map(a => {
            const v = a.lastVerify || {};
            // 状态口径统一由服务端 health 决定（配置状态 + 校验结果 + 时间三合一）。
            // 前端不再自己拼判据，否则「超过 7 天待复查」这类规则会两处打架。
            let statusClass = '';
            let statusText = '未配置';
            if (a.configured) {
                statusText = '已配置';
                const h = a.health;
                if (h === 'expired') {
                    statusClass = 'bad';
                    statusText = '已失效';
                } else if (h === 'stale') {
                    // 用过但太久没复查：不标红（可能还好着），只提醒去看一眼
                    statusClass = '';
                    statusText = '待复查';
                } else if (h === 'unchecked') {
                    // 跨版本升级后旧快照会被服务端判成「待重新校验」（healthText 已给出文案），
                    // 这里优先用它，别把「换镜像了要重查」显示成单纯的「未校验」
                    statusClass = '';
                    statusText = a.healthText || '未校验';
                } else if (h === 'structural') {
                    statusClass = '';
                    statusText = a.healthText || '待确认';
                } else if (h === 'ok') {
                    if (v.verified === 'structural') {
                        // 只做了结构校验的平台不标「已登录/会员」，避免给出没根据的绿色。
                        // 例外：咪咕这类「拿取链实测」得出会员结论的（isVip 是布尔值），
                        // 结论有依据，照实显示——总比只给一句「结构校验通过」有用。
                        if (typeof v.isVip === 'boolean') {
                            statusClass = v.isVip ? 'vip' : 'ok';
                            statusText = v.isVip ? '会员' : '非会员';
                        } else {
                            statusClass = 'ok';
                            statusText = '结构校验通过';
                        }
                    } else {
                        statusClass = v.isVip ? 'vip' : 'ok';
                        statusText = v.isVip ? '会员' : '非会员';
                    }
                } else if (v.ok) {
                    if (v.verified === 'structural' && typeof v.isVip !== 'boolean') {
                        statusClass = 'ok';
                        statusText = '结构校验通过';
                    } else {
                        statusClass = v.isVip ? 'vip' : 'ok';
                        statusText = v.isVip ? '会员' : '非会员';
                    }
                } else if (v.at) {
                    if (v.verified === 'structural') {
                        statusClass = '';
                        statusText = '待确认';
                    } else {
                        statusClass = 'bad';
                        statusText = '校验未通过';
                    }
                }
            }

            // 把「多久之前校验的」写出来：失效提示最容易失效的地方就是
            // 挂着一个三个月前的绿色「已登录」，用户以为一切正常
            let ageText = '';
            if (typeof a.ageHours === 'number') {
                ageText = a.ageHours < 1
                    ? '刚刚校验'
                    : (a.ageHours < 24 ? `${a.ageHours} 小时前校验` : `${Math.round(a.ageHours / 24)} 天前校验`);
            }

            const isKglite = a.id === 'kglite';
            const isWy = a.id === 'wy';
            const isMg = a.id === 'mg';
            const isTx = a.id === 'tx';
            const isKg = a.id === 'kg';
            const isKw = a.id === 'kw';
            const items = Array.isArray(a.accounts) ? a.accounts : [];

            // 两层折叠状态（默认全收起）：切折叠只改 DOM 显示，不整卡重渲染，避免冲掉正在填的表单。
            // 状态存在 this._accFold 里，刷新数据重渲染后仍保持用户当前展开状态。
            if (!this._accFold) this._accFold = {};
            const isFoldOpen = (key) => !!this._accFold[key];
            const foldBodyStyle = (key) => isFoldOpen(key) ? '' : ' style="display:none;"';
            const foldBarCls = (key) => 'music-acc-fold-bar' + (isFoldOpen(key) ? ' is-open' : '');

            const itemBadge = (it) => {
                const h = it.health;
                const v = it.lastVerify || {};
                if (h === 'expired') return { cls: 'bad', text: it.healthText || '已失效' };
                if (h === 'stale') return { cls: '', text: '待复查' };
                if (h === 'unchecked') return { cls: '', text: '未校验' };
                if (h === 'structural') return { cls: '', text: it.healthText || '待确认' };
                if (h === 'ok') {
                    if (v.verified === 'structural') {
                        return { cls: 'ok', text: typeof v.isVip === 'boolean' ? (v.isVip ? '会员' : '正常') : '结构通过' };
                    }
                    return { cls: v.isVip ? 'vip' : 'ok', text: v.isVip ? '会员' : '已登录' };
                }
                return { cls: '', text: '未配置' };
            };

            const renderAcctRow = (it) => {
                const b = itemBadge(it);
                const roleTag = it.primary
                    ? `<span class="music-acc-acct-tag is-primary" title="主账号：日常取链只走这个号">主</span>`
                    : `<span class="music-acc-acct-tag is-backup" title="备号：平时静置不占在线，仅按任务计划与定期巡检短暂上线">备</span>`;
                return `<div class="music-acc-acct${it.primary ? ' is-primary' : ''}" data-item-id="${it.id}">
                    ${roleTag}
                    <span class="music-acc-acct-name" title="${this.escapeHtml(it.label)}">${this.escapeHtml(it.label)}</span>
                    <span class="music-acc-status ${b.cls}">${b.text}</span>
                    ${isKglite ? `<span class="music-acc-acct-vip" id="music-acc-vip-${it.id}"></span>` : ''}
                    <span class="music-acc-acct-ops">
                        <button type="button" class="music-acc-mini-btn"
                            onclick="app.verifyMusicAccount('${a.id}', false, '${it.id}')">验证</button>
                        <button type="button" class="music-acc-mini-btn music-acc-more-btn" title="更多操作"
                            onclick="app.openMusicAccountMenu(event, this, '${a.id}', '${it.id}')">⋯</button>
                    </span>
                    ${(isKglite || isWy) ? `<div class="music-acc-task-line" id="music-acc-task-line-${a.id}-${it.id}" onclick="app.toggleAccountTaskDetail('${a.id}', '${it.id}')" style="display:none;"></div>
                    <div class="music-acc-task-detail" id="music-acc-task-detail-${a.id}-${it.id}"></div>` : ''}
                </div>`;
            };

            const primaryItems = items.filter(it => it.primary);
            const backupItems = items.filter(it => !it.primary);
            const primaryRow = primaryItems.length
                ? `<div class="music-acc-primary-box">
                       <div class="music-acc-accounts">${primaryItems.map(renderAcctRow).join('')}</div>
                   </div>`
                : '';

            const backupKey = `backups_${a.id}`;
            const backupSummary = this._backupFoldSummary(a, backupItems);
            const autoSwitchRow = items.length >= 2
                ? `<label class="music-acc-autoswitch is-compact" style="margin-top:6px;"
                       title="主号失效时自动切换到下一个可用账号。默认关闭；仅当确认主号登录态失效、且备号现场验证通过才切换，10 分钟内最多切一次">
                       <input type="checkbox" ${a.autoSwitch ? 'checked' : ''}
                           onchange="app.toggleMusicAccountAutoSwitch('${a.id}', this)">
                       <span class="music-acc-autoswitch-text">主号失效自动切换</span>
                   </label>`
                : '';
            const accountsSection = `<div class="music-acc-section" style="margin-top:0;padding-top:0;border-top:none;">
                ${primaryRow}
                <div class="${foldBarCls(backupKey)}" onclick="app.toggleAccFold('${backupKey}', this)">
                    <span>备号（${backupItems.length}）${items.length ? '' : ' · 主号未配置'}</span>
                    <span class="music-acc-fold-right">
                        <span class="music-acc-fold-summary" title="备号平时不主动在线，只在跑每日任务（领VIP/福利/听歌）与定期巡检时短暂上线">${backupSummary}</span>
                        <span class="music-acc-chev">▾</span>
                    </span>
                </div>
                <div id="acc-fold-${backupKey}" class="music-acc-fold-body"${foldBodyStyle(backupKey)}>
                    <div class="music-acc-fold-tip">主号取链、备号任务期上线。备号每天领 VIP / 福利 / 听歌均串行错峰；保活心跳号间随机隔 10~45 秒。</div>
                    ${backupItems.length ? `<div class="music-acc-accounts">${backupItems.map(renderAcctRow).join('')}</div>` : ''}
                    ${autoSwitchRow}
                    <div class="music-acc-section-foot" style="margin-top:8px;">
                        <button type="button" class="btn-secondary music-acc-add-btn"
                            onclick="app.openMusicAccountAddMenu(event, this, '${a.id}')">＋ 添加备号 ▾</button>
                    </div>
                </div>
            </div>`;

            // 概念版「自动领 VIP + 登录态续期」：外层统一由卡片「设置 ▾」抽屉收纳，
            // 抽屉内部不再套一层小折叠，展开即所见，减少三层点击深度。
            const autoCfg = this._kgliteAuto || {};
            const autoSummary = this._kgliteAutoSummaryText(autoCfg);
            const autoSection = isKglite
                ? `<div class="music-acc-section">
                       <div class="music-acc-section-title">
                           <span>自动领会员与登录态续期</span>
                           <span class="music-acc-section-sub" id="kglite-auto-summary" style="display:none;">${autoSummary}</span>
                       </div>
                       <div class="music-acc-auto-body" id="kglite-auto-body">
                           <div class="music-acc-auto-grid">
                               <label class="music-acc-auto-field music-acc-auto-field--switch">
                                   <input type="checkbox" id="kglite-auto-claim" onchange="app.refreshKugouLiteAutoSummary()"> 每天自动领取
                               </label>
                               <label class="music-acc-auto-field">开始时间
                                   <select id="kglite-start-hour" onchange="app.refreshKugouLiteAutoSummary()">
                                       ${Array.from({ length: 24 }, (_, h) => `<option value="${h}">${String(h).padStart(2, '0')}:00</option>`).join('')}
                                   </select>
                               </label>
                               <label class="music-acc-auto-field" title="每天自动领取跑几轮。每轮会把当日额度领满（8 次 × 3 小时 = 一天），所以 1 轮就能续上；多几轮只是为了防容器重启错过某一轮。轮与轮之间是**随机不等额**间隔（不是固定每 X 小时），默认 3 轮，范围 1~24">
                                   每日领取轮数
                                   <input type="number" id="kglite-rounds" min="1" max="24" step="1" oninput="app.refreshKugouLiteAutoSummary()">
                               </label>
                               <label class="music-acc-auto-field" title="同一轮里，账号与账号之间的错峰等待（秒级）；每次在区间里随机取一个值，避免固定节奏被风控认成脚本。这是账号间隔，不是轮间隔">
                                   账号间隔最短（秒）
                                   <input type="number" id="kglite-gap-min" min="5" max="3600" step="5" oninput="app.refreshKugouLiteAutoSummary()">
                               </label>
                               <label class="music-acc-auto-field" title="同一轮里，账号与账号之间的错峰等待（秒级）；每次在区间里随机取一个值，避免固定节奏被风控认成脚本。这是账号间隔，不是轮间隔">
                                   账号间隔最长（秒）
                                   <input type="number" id="kglite-gap-max" min="5" max="3600" step="5" oninput="app.refreshKugouLiteAutoSummary()">
                               </label>
                               <label class="music-acc-auto-field" title="只在会员快到期时才补领：剩余时长少于这个值才动手，够用就跳过，避免把每天额度全用掉。填 0 = 不限，不管剩多久每轮都补（时长只增不减，但天天都跑满轮任务）">
                                   VIP 剩余少于（小时才补，0=不限）
                                   <input type="number" id="kglite-min-remain" min="0" max="720" oninput="app.refreshKugouLiteAutoSummary()">
                               </label>
                           </div>
                           <div class="music-acc-auto-actions">
                               <button type="button" class="btn-primary" onclick="app.saveKugouLiteAutoClaim(this)">保存设置</button>
                               <button type="button" class="btn-secondary" onclick="app.claimKugouLiteVip(this,'__all__')">立即全部领取</button>
                           </div>
                       </div>
                       <div class="music-acc-auto-tip">领会员 = 完成听歌/广告任务换 VIP（每天上限 8 次 × 3 小时 = 24 小时）；与下方「听歌上报」互不相干。</div>
                       <div class="music-acc-auto-tip" id="kglite-next-run"></div>
                       <div class="music-acc-last-round" id="kglite-last-round" style="display:none;" onclick="this.classList.toggle('is-expanded')"></div>
                       <div class="music-acc-auto-grid" style="margin-top:6px;">
                           <label class="music-acc-auto-field music-acc-auto-field--switch"
                               title="概念版 App token 约 60 天过期，过期后取链与领会员全部失效，只能重新扫码或收短信。开启后每个账号在自己的时间点静默续一次，不需要你在场。">
                               <input type="checkbox" id="kglite-token-refresh" onchange="app.onKugouLiteTokenRefreshChange()"> 自动续期登录态
                           </label>
                           <label class="music-acc-auto-field"
                               title="续期间隔下限（天）。实际间隔在 [下限, 上限] 之间随机抽取，所以不是固定星期几；账号之间会自动错开，至少隔 4 小时">
                               续期间隔最短（天）
                               <input type="number" id="kglite-refresh-min" min="1" max="30" step="1" oninput="app.refreshKugouLiteAutoSummary()" onchange="app.onKugouLiteTokenRefreshChange()">
                           </label>
                           <label class="music-acc-auto-field" title="续期间隔上限（天）">
                               续期间隔最长（天）
                               <input type="number" id="kglite-refresh-max" min="1" max="60" step="1" oninput="app.refreshKugouLiteAutoSummary()" onchange="app.onKugouLiteTokenRefreshChange()">
                           </label>
                       </div>
                       <div class="music-acc-auto-actions">
                           <button type="button" class="btn-primary" onclick="app.saveKugouLiteAutoClaim(this)">保存设置</button>
                           <button type="button" class="btn-secondary" title="按定时同口径续期所有已到期的账号（主号+备号）" onclick="app.refreshKugouLiteTokenNow(this, 'due')">续期到期账号</button>
                           <button type="button" class="btn-secondary" title="忽略排程，给所有账号（含备号）各续一次，号间随机错峰" onclick="app.refreshKugouLiteTokenNow(this, 'all')">全部续期</button>
                       </div>
                       <div class="music-acc-auto-tip">「续期到期账号」与定时任务同口径处理所有到期号（含备号）；「全部续期」对所有号立即续一次。单号续期可在该账号行「⋯」里操作。</div>
                       <div class="music-acc-auto-tip" id="kglite-refresh-state"></div>
                   </div>`
                : '';

            // 网易云「自动听歌刷等级」设置区：对齐概念版自动领会员的折叠样式。
            // 默认关（有风控风险，需显式开启）；收起时标题行给摘要，展开是表单。
            const listeningCfg = this._wyListening || {};
            const listeningOpen = !!this._wyListeningOpen;
            const listeningSummary = this._wyListeningSummaryText(listeningCfg);
            const benefitsCfg = this._wyBenefits || {};
            const benStartHour = typeof benefitsCfg.startHour === 'number' ? benefitsCfg.startHour : 8;
            const benEnabled = benefitsCfg.enabled !== false;
            const neteaseBenefitsSection = isWy
                ? `<div class="music-acc-section">
                       <div class="music-acc-section-title">
                           <span>每日福利任务</span>
                           <span class="music-acc-section-sub" id="wy-benefits-summary">${benEnabled ? `${String(benStartHour).padStart(2, '0')}:00 自动跑` : '自动已关闭'}</span>
                       </div>
                       <div class="music-acc-auto-grid">
                           <label class="music-acc-auto-field music-acc-auto-field--switch"
                               title="云贝签到、连签奖励、黑胶乐签、成长值领取、任务领奖等每日福利。关闭后不会自动执行，仍可手动点「立即跑一次福利」。">
                               <input type="checkbox" id="wy-benefits-enabled" ${benEnabled ? 'checked' : ''} onchange="app.onNeteaseBenefitsToggle()"> 开启每日福利
                           </label>
                           <label class="music-acc-auto-field">开始时间
                               <select id="wy-benefits-start-hour">
                                   ${Array.from({ length: 24 }, (_, h) => `<option value="${h}"${h === benStartHour ? ' selected' : ''}>${String(h).padStart(2, '0')}:00</option>`).join('')}
                               </select>
                           </label>
                           <label class="music-acc-auto-field" title="探索小众歌曲云贝任务：每首真实等待满 30 秒再领取，每天最多 10 首">
                               <input type="checkbox" id="wy-yunbei-listen" ${benefitsCfg.yunbeiListenEnabled !== false ? 'checked' : ''}> 听歌得云贝
                           </label>
                           <label class="music-acc-auto-field" title="红心 3 首会员单曲推进 VIP 成长任务；红完立刻取消红心，不会污染你的红心歌单">
                               <input type="checkbox" id="wy-vip-heart" ${benefitsCfg.vipHeartEnabled !== false ? 'checked' : ''}> 红心会员单曲任务
                           </label>
                       </div>
                       <div class="music-acc-auto-actions">
                           <button type="button" class="btn-primary" onclick="app.saveNeteaseBenefits(this)">保存福利设置</button>
                           <button type="button" class="btn-secondary" onclick="app.runNeteaseBenefitsNow(this)">立即跑一次福利</button>
                       </div>
                       <div class="music-acc-auto-tip" id="wy-benefits-state">「每日福利」领云贝与 VIP 成长值；下方「自动听歌」刷听歌量/等级，两者互不影响。</div>
                   </div>`
                : '';
            const neteaseListeningSection = isWy
                ? `<div class="music-acc-section">
                       <div class="music-acc-section-title">
                           <span>自动听歌刷等级</span>
                           <span class="music-acc-section-sub" id="wy-listening-summary">${listeningSummary}</span>
                       </div>
                       <div class="music-acc-auto-body" id="wy-listening-body">
                           <div class="music-acc-auto-grid">
                               <label class="music-acc-auto-field music-acc-auto-field--switch"
                                   title="默认关：用账号 Cookie 模拟真实网页播放（取链→拉流→真实等待→weblog 双事件上报），能让周榜与等级 nowPlayCount +1。有风控风险，确认需要再开。">
                                   <input type="checkbox" id="wy-listening-enabled" onchange="app.refreshNeteaseListeningSummary()"> 每天自动听歌
                               </label>
                               <label class="music-acc-auto-field">开始时间
                                   <select id="wy-listening-start-hour" onchange="app.refreshNeteaseListeningSummary()">
                                       ${Array.from({ length: 24 }, (_, h) => `<option value="${h}">${String(h).padStart(2, '0')}:00</option>`).join('')}
                                   </select>
                               </label>
                               <label class="music-acc-auto-field" title="每号每天播放几首（1~100）。每首单独取链、真实等待、上报">
                                   每天播放首数
                                   <input type="number" id="wy-listening-daily-target" min="1" max="100" step="1" oninput="app.refreshNeteaseListeningSummary()">
                               </label>
                               <label class="music-acc-auto-field" title="每首真实等待秒数下限（30~600，与上报 time 一致）">
                                   每首最短（秒）
                                   <input type="number" id="wy-listening-play-min" min="30" max="600" step="5" oninput="app.refreshNeteaseListeningSummary()">
                               </label>
                               <label class="music-acc-auto-field" title="每首真实等待秒数上限（随机区间，默认 60~90 秒）">
                                   每首最长（秒）
                                   <input type="number" id="wy-listening-play-max" min="30" max="600" step="5" oninput="app.refreshNeteaseListeningSummary()">
                               </label>
                               <label class="music-acc-auto-field" title="两首歌之间的错峰间隔下限（秒，随机区间）">
                                   歌曲间隔最短（秒）
                                   <input type="number" id="wy-listening-gap-min" min="5" max="3600" step="5" oninput="app.refreshNeteaseListeningSummary()">
                               </label>
                               <label class="music-acc-auto-field" title="两首歌之间的错峰间隔上限（秒，随机区间）">
                                   歌曲间隔最长（秒）
                                   <input type="number" id="wy-listening-gap-max" min="5" max="3600" step="5" oninput="app.refreshNeteaseListeningSummary()">
                               </label>
                               <label class="music-acc-auto-field" title="取歌的歌单 ID（网易云歌单链接里的数字），每轮从它随机抽歌">
                                   歌单 ID
                                   <input type="text" id="wy-listening-playlist-id" maxlength="20" inputmode="numeric" oninput="app.refreshNeteaseListeningSummary()">
                               </label>
                               <label class="music-acc-auto-field" title="上报后复查等待秒数（≥45 秒，服务端结算有 18~40 秒延迟）">
                                   复查等待（秒）
                                   <input type="number" id="wy-listening-check-wait" min="10" max="180" step="5" oninput="app.refreshNeteaseListeningSummary()">
                               </label>
                           </div>
                           <div class="music-acc-auto-actions">
                               <button type="button" class="btn-primary" onclick="app.saveNeteaseListening(this)">保存设置</button>
                               <button type="button" class="btn-secondary" onclick="app.runNeteaseListeningNow(this)">立即跑一轮</button>
                           </div>
                           <div class="music-acc-auto-tip">默认关闭；开启后用平台账号的 Cookie 模拟播放。每天到点按节奏一轮跑完（不再切 8 首小批长睡）：第 1 个号准点先听，后续号随机错峰 8~15 分钟再开始，取链与上报请求全局错开至少 5~6 秒防同 IP 风控；若服务重启打断，5~10 分钟后自动接着账本补当日剩余首数。满级（level≥10）账号自动跳过。</div>
                           ${items.length >= 2 ? `<div class="music-acc-overrides" id="wy-account-overrides">
                               <div class="music-acc-overrides-title">单账号差异化设置（留空跟随全局）</div>
                               ${items.map(it => `<div class="music-acc-override-row" data-acc-id="${this.escapeHtml(it.id)}">
                                   <span class="music-acc-override-name">${this.escapeHtml(it.label || it.id)}</span>
                                   <label title="取消勾选则该账号不跑自动听歌（含手动立即跑一轮）"><input type="checkbox" data-field="listeningEnabled" checked> 听歌</label>
                                   <label title="仅控制这个号是否参与「每日福利任务」（需上方每日福利总开关开启才生效）"><input type="checkbox" data-field="benefitsEnabled" checked> 参与福利</label>
                                   <label title="该账号每天播放首数（1~100），留空跟随全局">首数 <input type="number" data-field="dailyTarget" min="1" max="100" step="1" style="width:64px" placeholder="全局"></label>
                               </div>`).join('')}
                           </div>` : ''}
                       </div>
                       <div class="music-acc-auto-tip" id="wy-listening-state"></div>
                   </div>`
                : '';

            // 网易云卡片内的分平台开关：默认开，只影响网易云 weblog 最近播放
            const prCfg = this._playbackReport || {};
            const prWyOn = !(prCfg.sources && prCfg.sources.wy === false);
            const wyPlaybackSection = isWy
                ? `<div class="music-acc-section">
                       <div class="music-acc-section-title"><span>听歌上报 · 网易云</span></div>
                       <div class="music-acc-auto-grid">
                           <label class="music-acc-auto-field music-acc-auto-field--switch"
                               title="分平台开关：关掉后只是网易云这一家不报，总闸和别的平台不受影响">
                               <input type="checkbox" id="wy-playback-source-wy" ${prWyOn ? 'checked' : ''}
                                   onchange="app.saveNeteasePlaybackReport()"> 网易云上报
                           </label>
                       </div>
                       <div class="music-acc-auto-tip">开启后，用网易云账号取链播放的歌会按真实已播时长上报到网易云最近播放（weblog 双事件）。</div>
                   </div>`
                : '';

            // 酷狗概念版卡片内的分平台开关：默认关，只影响概念版 upload_songs 听歌历史
            const prLiteOn = prCfg.sources && prCfg.sources.kglite === true;
            const kglitePlaybackSection = isKglite
                ? `<div class="music-acc-section">
                       <div class="music-acc-section-title"><span>听歌上报 · 酷狗概念版</span></div>
                       <div class="music-acc-auto-grid">
                           <label class="music-acc-auto-field music-acc-auto-field--switch"
                               title="只把你在本站用概念版账号听过的歌同步到概念版 App 的听歌历史里。注意：不会领会员，也不会增加每天 8 次的领会员额度。">
                               <input type="checkbox" id="wy-playback-source-kglite" ${prLiteOn ? 'checked' : ''}
                                   onchange="app.saveNeteasePlaybackReport()"> 同步听歌历史
                           </label>
                       </div>
                       <div class="music-acc-auto-tip">只同步听歌记录到概念版历史，<b>不会领会员、也不增加每天 8 次的领取额度</b>；领会员请用上面的「自动领会员」。</div>
                   </div>`
                : '';

            // 咪咕卡片内的分平台开关：默认关，影响咪咕畅听模式点亮（listen-freely/report）
            const prMgOn = prCfg.sources && prCfg.sources.mg === true;
            const miguPlaybackSection = isMg
                ? `<div class="music-acc-section">
                       <div class="music-acc-section-title"><span>听歌上报 · 咪咕</span></div>
                       <div class="music-acc-auto-grid">
                           <label class="music-acc-auto-field music-acc-auto-field--switch"
                               title="分平台开关：咪咕畅听默认关。开启后，在咪咕畅听模式用咪咕账号取链播放满阈值时，按真实已播时长上报到对应畅听场景（listen-freely/report）">
                               <input type="checkbox" id="wy-playback-source-mg" ${prMgOn ? 'checked' : ''}
                                   onchange="app.saveNeteasePlaybackReport()"> 咪咕畅听上报
                           </label>
                       </div>
                       <div class="music-acc-auto-tip">开启后，在「咪咕畅听」模式用咪咕账号取链播放的歌，按真实已播时长上报到当前畅听场景（V005 签名 listen-freely/report，点亮场景）。</div>
                   </div>`
                : '';

            // 酷狗标准版卡片内的签到领时长设置区
            const kgCheckIn = this._kgCheckIn || {};
            const kgCheckInSection = isKg
                ? `<div class="music-acc-section">
                       <div class="music-acc-section-title">
                           <span>签到领时长 · 酷狗标准版</span>
                           <span class="music-acc-section-sub" id="kg-checkin-summary" style="display:none;"></span>
                       </div>
                       <div class="music-acc-auto-grid">
                           <label class="music-acc-auto-field music-acc-auto-field--switch"
                               title="自动签到领 2 小时免费听（check_in 签名已对拍）。先读资格，有时长或今日已签就停">
                               <input type="checkbox" id="kg-checkin-enabled" ${kgCheckIn.enabled === true ? 'checked' : ''}
                                   onchange="app.saveKugouStdCheckIn()"> 自动签到领 2 小时
                           </label>
                           <label class="music-acc-auto-field" title="自动路径每天几点起跑">开始时间
                               <select id="kg-checkin-start-hour" onchange="app.saveKugouStdCheckIn()">
                                   ${Array.from({ length: 24 }, (_, h) => `<option value="${h}" ${kgCheckIn.startHour === h ? 'selected' : ''}>${String(h).padStart(2, '0')}:00</option>`).join('')}
                               </select>
                           </label>
                           <label class="music-acc-auto-field" title="剩余免费听时长 ≤ 这个小时数才自动签到（0=不限，类似概念版 minRemainHours）">到期前签到（小时，0=不限）
                               <input type="number" id="kg-checkin-min-remain" min="0" max="720" step="1" value="${typeof kgCheckIn.minRemainHours === 'number' ? kgCheckIn.minRemainHours : 0}"
                                   onchange="app.saveKugouStdCheckIn()">
                           </label>
                           <label class="music-acc-auto-field" title="自动路径两次签到最短间隔（秒）">最短间隔（秒）
                               <input type="number" id="kg-checkin-min-gap" min="30" max="3600" step="30" value="${typeof kgCheckIn.minGapSeconds === 'number' ? kgCheckIn.minGapSeconds : 300}"
                                   onchange="app.saveKugouStdCheckIn()">
                           </label>
                       </div>
                       <div class="music-acc-auto-tip">每日资格池 10×30 分钟（5 小时）+ 进度条广告 2h/3h/2h + 签到 2 小时；全部是免费听时长，不是会员，无领取码。详细过程（资格/闸门/签名/响应/账本）见服务器日志。</div>
                       <div class="music-acc-auto-actions">
                           <button type="button" class="btn-primary" onclick="app.claimKugouStdCheckInNow(this)">立即签到一次</button>
                           <button type="button" class="btn-secondary" onclick="app.loadKugouStdCheckIn()">刷新资格</button>
                       </div>
                       <div class="music-acc-auto-tip" id="kg-checkin-state">先读资格，有免费时长或今日已签到就跳过；手动签到绕过总开关。</div>
                   </div>`
                : '';

            // 酷狗标准版积分档位领奖：开关 + 单轮档数（间隔固定内置）
            const h5c = this._kgH5Claim || {};
            const kgH5ClaimSection = isKg
                ? `<div class="music-acc-section">
                       <div class="music-acc-section-title"><span>积分档位领奖 · 酷狗标准版</span></div>
                       <div class="music-acc-auto-grid">
                           <label class="music-acc-auto-field music-acc-auto-field--switch"
                               title="定时轮自动领取已达标且未领的积分档位。默认关；手动「立即领取」不受此开关限制">
                               <input type="checkbox" id="kg-h5c-enabled" ${h5c.enabled === true ? 'checked' : ''}
                                   onchange="app.saveKugouH5Claim()"> 启用积分档位自动领奖
                           </label>
                           <label class="music-acc-auto-field" title="定时轮单次最多领几个已达标档位（1~12）">单轮最多领（档）
                               <input type="number" id="kg-h5c-max-levels" min="1" max="12" step="1" value="${typeof h5c.maxLevelsPerRun === 'number' ? h5c.maxLevelsPerRun : 6}"
                                   onchange="app.saveKugouH5Claim()">
                           </label>
                       </div>
                       <div class="music-acc-auto-actions">
                           <button type="button" class="btn-primary" onclick="app.claimKugouH5ClaimNow(this)">立即领取一次</button>
                       </div>
                       <div class="music-acc-auto-tip">每日听歌达标后档位可领；领多少、间隔多少由内置策略控制。详细过程（档位/账本/响应）见服务器日志。</div>
                   </div>`
                : '';

            // 酷狗标准版福利红卡 2238：每日看视频领 1 天豪华 VIP（纯协议，taskid=2238 / gift_id=3518）
            const rc = this._kgRedCard || {};
            const rcState = this._kgRedCardState || {};
            const rcAccounts = Array.isArray(rcState.accounts) ? rcState.accounts : [];
            const rcRow = (acc) => {
                const mark = acc.claimedToday ? '✅今日已领' : (acc.task && acc.task.exchange_status === 2 ? '✅已领(平台)' : '⏳待领');
                const vipEnd = acc.vip && acc.vip.vip_end_time;
                const vip = acc.vip && acc.vip.is_vip === 1
                    ? `· 豪华VIP至 ${vipEnd}` : (acc.vip && acc.vip.error ? `· VIP查询失败` : '');
                const err = acc.error ? `· ❌${acc.error}` : '';
                return `<div>· ${this.escapeHtml(acc.label || acc.itemId)}：${mark}${vip}${err}</div>`;
            };
            const kgRedCardSection = isKg
                ? `<div class="music-acc-section">
                       <div class="music-acc-section-title"><span>福利红卡 1 天豪华 VIP · 酷狗标准版</span></div>
                       <div class="music-acc-auto-grid">
                           <label class="music-acc-auto-field music-acc-auto-field--switch"
                               title="每日自动看视频领 1 天豪华 VIP（taskid=2238）。默认开；风控/凭据失效自动熔断当日整线，次日恢复">
                               <input type="checkbox" id="kg-rc-enabled" ${rc.enabled === true ? 'checked' : ''}
                                   onchange="app.saveKugouRedCard()"> 启用福利红卡自动领取
                           </label>
                           <label class="music-acc-auto-field" title="每日自动领取的开始小时（0~23，北京时间，实际执行再加 0~30 分钟抖动）">开始小时
                               <input type="number" id="kg-rc-start-hour" min="0" max="23" step="1" value="${typeof rc.startHour === 'number' ? rc.startHour : 9}"
                                   onchange="app.saveKugouRedCard()">
                           </label>
                           <label class="music-acc-auto-field" title="多账号之间最小间隔秒（5~3600）">账号间隔下限（秒）
                               <input type="number" id="kg-rc-gap-min" min="5" max="3600" step="1" value="${typeof rc.accountGapMinSeconds === 'number' ? rc.accountGapMinSeconds : 60}"
                                   onchange="app.saveKugouRedCard()">
                           </label>
                           <label class="music-acc-auto-field" title="多账号之间最大间隔秒（5~7200）">账号间隔上限（秒）
                               <input type="number" id="kg-rc-gap-max" min="5" max="7200" step="1" value="${typeof rc.accountGapMaxSeconds === 'number' ? rc.accountGapMaxSeconds : 600}"
                                   onchange="app.saveKugouRedCard()">
                           </label>
                       </div>
                       <div class="music-acc-auto-actions">
                           <button type="button" class="btn-primary" onclick="app.claimKugouRedCardNow(this)">立即领取一次</button>
                       </div>
                       <div class="music-acc-auto-tip" id="kg-rc-state">${rcAccounts.length ? rcAccounts.map(rcRow).join('') : '无账号或尚未读状态；先刷新页面读取。'}${rcState.breaker && rcState.breaker.tripped ? `<div>⚠️ 当日熔断：${this.escapeHtml(rcState.breaker.reason || '')}（次日自动恢复）</div>` : ''}</div>
                       <div class="music-acc-auto-tip">领取链路：task/info 闸 → submit（看视频档）→ gift/excharge 兑换（coins 取服务端原值）→ vipinfoV2 核实。账本 14 天滚动、幂等闸防重复；详细过程（三道闸/失败分型/熔断）见服务器日志。</div>
                   </div>`
                : '';

            // 咪咕卡片内的 AI豆兑换设置区：攒够豆自动兑 1 天天籁体验会员
            const mgBean = this._mgAiBean || {};
            const mgBeanCfg = mgBean.config || {};
            const mgBeanTask = mgBean.task || {};
            const mgBeanToday = mgBean.today || {};
            const mgBeanSection = isMg
                ? `<div class="music-acc-section">
                       <div class="music-acc-section-title">
                           <span>AI豆兑换 · 咪咕</span>
                           <span class="music-acc-section-sub" id="mg-bean-summary" style="display:none;"></span>
                       </div>
                       <div class="music-acc-auto-grid">
                           <label class="music-acc-auto-field music-acc-auto-field--switch"
                               title="自动兑换总开关。默认关；先读 song-task 攒豆数，够阈值且今天未兑才调 member/redeem">
                               <input type="checkbox" id="mg-bean-enabled" ${mgBeanCfg.enabled === true ? 'checked' : ''}
                                   onchange="app.saveMiguAiBean()"> 自动兑换 1 天天籁体验会员
                           </label>
                           <label class="music-acc-auto-field" title="攒够几颗 AI豆才自动兑换（真机 5 豆兑 1 天体验会员）">兑换阈值（AI豆）
                               <input type="number" id="mg-bean-min" min="1" max="100" step="1" value="${typeof mgBeanCfg.minBeans === 'number' ? mgBeanCfg.minBeans : 5}"
                                   onchange="app.saveMiguAiBean()">
                           </label>
                           <label class="music-acc-auto-field" title="会员剩余时长 ≤ 这个小时数才自动兑换（0=不限，类概念版；每日仍只读任务表攒豆）">会员到期前兑换（小时，0=不限）
                               <input type="number" id="mg-bean-ahead-hours" min="0" max="720" step="1" value="${typeof mgBeanCfg.aheadHours === 'number' ? mgBeanCfg.aheadHours : 24}"
                                   onchange="app.saveMiguAiBean()">
                           </label>
                           <label class="music-acc-auto-field" title="自动路径每天几点起跑">开始时间
                               <select id="mg-bean-start-hour" onchange="app.saveMiguAiBean()">
                                   ${Array.from({ length: 24 }, (_, h) => `<option value="${h}" ${mgBeanCfg.startHour === h ? 'selected' : ''}>${String(h).padStart(2, '0')}:00</option>`).join('')}
                               </select>
                           </label>
                           <label class="music-acc-auto-field" title="自动路径两次兑换最短间隔（秒）">最短间隔（秒）
                               <input type="number" id="mg-bean-min-gap" min="30" max="3600" step="30" value="${typeof mgBeanCfg.minGapSeconds === 'number' ? mgBeanCfg.minGapSeconds : 300}"
                                   onchange="app.saveMiguAiBean()">
                           </label>
                       </div>
                       <div class="music-acc-auto-actions">
                           <button type="button" class="btn-primary" onclick="app.claimMiguAiBeanNow(this)">立即兑换一次</button>
                           <button type="button" class="btn-secondary" onclick="app.loadMiguAiBean()">刷新 AI豆</button>
                       </div>
                       <div class="music-acc-auto-tip">不兑换也会每日读 song-task 攒豆；只到会员剩余 ≤「到期前兑换」阈值才用豆续 1 天。详细过程（任务档位/豆数/会员到期/闸门/签名/响应/账本）见服务器日志。</div>
                       <div class="music-acc-auto-tip" id="mg-bean-state">${mgBeanTask.ok ? `当前 ${mgBeanTask.aiBeanNum || 0} 豆 · ` : ''}今日兑换 ${mgBeanToday.okCount || 0} 次；手动兑换绕过总开关，但仍走余额闸门。</div>
                       <div class="music-acc-last-round" id="mg-bean-last-round" style="display:none;"></div>
                   </div>`
                : '';

            // 咪咕日常任务（qsq/评论/打卡/国风）窗口设置：开关 + 四组时段，抖动/间隔不暴露
            const mdt = this._mgDailyTask || {};
            const mdtInputCss = 'padding:.22rem .4rem;font-size:.8rem;border-radius:6px;background:rgba(0,0,0,.18);border:1px solid rgba(127,127,127,.24);color:inherit;width:auto;';
            const mdtTime = (id, val) => `<input type="time" id="${id}" value="${typeof val === 'string' && /^\d{1,2}:\d{2}$/.test(val) ? val : ''}"
                                   style="${mdtInputCss}" onchange="app.saveMiguDailyTask()">`;
            const mdtRow = (label, sId, sVal, eId, eVal, title) => `<div title="${title}" style="display:flex;align-items:center;gap:8px;">
                           <span style="width:76px;flex:none;font-size:.78rem;color:var(--text-secondary,#8b8b8b);">${label}</span>
                           <span style="display:flex;align-items:center;gap:4px;">${mdtTime(sId, sVal)} ~ ${mdtTime(eId, eVal)}</span>
                       </div>`;
            const mgDailyTaskSection = isMg
                ? `<div class="music-acc-section">
                       <div class="music-acc-section-title"><span>日常任务 · 咪咕</span></div>
                       <div style="display:flex;flex-direction:column;gap:6px;margin-top:6px;">
                           <label title="每日 qsq/评论/打卡/国风领奖总开关。窗口内随机单点触发，打卡窗越界自动钳回平台硬窗"
                               style="display:flex;align-items:center;gap:.4rem;font-size:.78rem;color:var(--text-secondary,#8b8b8b);">
                               <input type="checkbox" id="mg-dt-enabled" ${mdt.enabled === true ? 'checked' : ''}
                                   onchange="app.saveMiguDailyTask()"> 启用日常任务自动轮
                           </label>
                           ${mdtRow('饭点打卡', 'mg-dt-noon-s', mdt.noonWindowStart, 'mg-dt-noon-e', mdt.noonWindowEnd, '平台硬窗 12:00-13:00，越界自动钳制')}
                           ${mdtRow('晚安打卡', 'mg-dt-night-s', mdt.nightWindowStart, 'mg-dt-night-e', mdt.nightWindowEnd, '平台硬窗 22:00-23:00，越界自动钳制')}
                       </div>
                       <div class="music-acc-auto-tip">打卡受平台硬窗 12:00-13:00 / 22:00-23:00 约束，窗口内随机触发；保存后立即重排。</div>
                   </div>`
                : '';

            // 咪咕每日流水线（miguDailyPipeline）：凌晨主阶段 → 早上签到联动补差 → 自动兑换
            const mp = (mdt.mgPipe && mdt.mgPipe.config) || this._mgPipeCfg || {};
            const mpSchedule = (mdt.mgPipe && Array.isArray(mdt.mgPipe.schedule)) ? mdt.mgPipe.schedule : [];
            const mpLabelMap = { nightMain: '凌晨主阶段', gfVideo: '国风视频', dailyKinds: '浏览+评论', morningSign: '早上签到联动链', morningCatchupOnly: '早上缺口补足(兜底)', eveningClaim: '晚间轻补领' };
            const mpNextText = mpSchedule.length
                ? mpSchedule.map(s => `${mpLabelMap[s.key] || s.key} ${s.bjTime || '-'}`).join(' · ')
                : '总开关关闭时不排程';
            const mpCb = (id, label, checked, tip) => `<label title="${tip || ''}" style="display:flex;align-items:center;gap:5px;font-size:.78rem;color:var(--text-secondary,#8b8b8b);cursor:pointer;">
                           <input type="checkbox" id="${id}" ${checked !== false ? 'checked' : ''} onchange="app.saveMiguPipe()"> ${label}
                       </label>`;
            const mpWin = (sId, sVal, eId, eVal, allowEmpty) => {
                const ok = v => typeof v === 'string' && /^\d{1,2}:\d{2}$/.test(v) ? v : '';
                return `<span style="display:flex;align-items:center;gap:4px;">
                           <input type="time" id="${sId}" value="${ok(sVal)}" style="${mdtInputCss}" onchange="app.saveMiguPipe()" title="${allowEmpty ? '留空=跟随凌晨主阶段' : ''}">
                           <span style="font-size:.72rem;color:var(--text-secondary,#8b8b8b);">~</span>
                           <input type="time" id="${eId}" value="${ok(eVal)}" style="${mdtInputCss}" onchange="app.saveMiguPipe()" title="${allowEmpty ? '留空=跟随凌晨主阶段' : ''}">
                       </span>`;
            };
            const mgPipeSection = isMg
                ? `<div class="music-acc-section">
                       <div class="music-acc-section-title"><span>每日流水线 · 咪咕</span></div>
                       <div style="display:flex;flex-direction:column;gap:6px;margin-top:6px;">
                           ${mpCb('mp-enabled', '启用咪咕每日流水线（接管旧自由任务/定时兑换）', mp.enabled, '关闭后回到旧的日常轮/兑换排程')}
                           <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:nowrap;gap:8px;padding-top:3px;">
                               ${mpCb('mp-night-main-enabled', '凌晨主阶段（国风听歌→全领）', mp.nightMainEnabled, '凌晨主阶段总开关：播国风歌单补缺口→全领，再做视频与日常')}
                               ${mpWin('mp-night-s', mp.nightMainWindowStart || '00:20', 'mp-night-e', mp.nightMainWindowEnd || '01:00')}
                           </div>
                           <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:6px;padding-left:18px;">
                               ${mpCb('mp-gf-song-enabled', '国风听歌任务', mp.gfSongEnabled, '国风听歌满额20分钟(10豆)，顺带计入普通听歌时长')}
                               <span style="font-size:.74rem;color:var(--text-secondary,#8b8b8b);">缺口驱动 · 播完即全领</span>
                           </div>
                           <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:6px;padding-left:18px;">
                               ${mpCb('mp-gf-video-enabled', '国风视频任务', mp.gfVideoEnabled, '演唱会视频挂机补满20分钟(10豆)→立即全领')}
                               ${mpWin('mp-video-s', mp.gfVideoWindowStart, 'mp-video-e', mp.gfVideoWindowEnd, true)}
                           </div>
                           <div style="font-size:.72rem;color:var(--text-secondary,#8b8b8b);padding-left:18px;">国风视频时间留空=紧跟凌晨国风听歌后；填了时间=按独立窗口跑（可挪到白天）</div>
                           <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;padding-left:18px;">
                               ${mpCb('mp-qsq-enabled', '浏览社区(qsq·8豆)', mp.qsqEnabled, '浏览社区任务，上报即自动入账')}
                               ${mpCb('mp-comment-enabled', '评论歌曲(5豆)', mp.commentEnabled, '随机模板库评论，上报即自动入账')}
                           </div>
                           <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:6px;padding-left:18px;">
                               <span style="font-size:.75rem;color:var(--text-secondary,#8b8b8b);">qsq+评论独立窗口</span>
                               ${mpWin('mp-daily-s', mp.dailyWindowStart, 'mp-daily-e', mp.dailyWindowEnd, true)}
                           </div>
                           <div style="font-size:.72rem;color:var(--text-secondary,#8b8b8b);padding-left:18px;">留空=跟随凌晨主阶段末尾执行；填时间=在独立窗口执行</div>
                           <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:6px;padding-top:4px;border-top:1px dashed rgba(127,127,127,.2);">
                               ${mpCb('mp-sign-enabled', '早上签到两件套（日签+AI豆签到）', mp.signEnabled, '签到后自动触发：全领→缺口补足→全领→自动兑换')}
                               ${mpWin('mp-sign-s', mp.signWindowStart || '07:30', 'mp-sign-e', mp.signWindowEnd || '08:30')}
                           </div>
                           <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;padding-left:18px;">
                               ${mpCb('mp-morning-catchup-enabled', '早上缺口补足', mp.morningCatchupEnabled, '紧跟签到自动开始（不设窗口）；普通7档已满则0秒不播')}
                               ${mpCb('mp-song-catchup-enabled', '含普通听歌补差', mp.songCatchupEnabled, '开启后普通7档未满部分继续播国风歌单补齐')}
                           </div>
                           <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:6px;padding-left:18px;">
                               <span style="font-size:.75rem;color:var(--text-secondary,#8b8b8b);" title="仅当上方「早上签到两件套」开关关闭、但「早上缺口补足」开启时，按此时点自己触发">签到关闭时补差兜底时点</span>
                               <input type="time" id="mp-fallback-time" value="${typeof mp.morningCatchupFallbackTime === 'string' ? mp.morningCatchupFallbackTime : '08:30'}" style="${mdtInputCss}" onchange="app.saveMiguPipe()">
                           </div>
                           <div style="padding-left:18px;">
                               ${mpCb('mp-redeem-enabled', '补差完成后自动兑换检查（+5~15分钟随机，余额/会员时效规则沿用上方 AI豆设置）', mp.redeemEnabled)}
                           </div>
                           <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:nowrap;gap:8px;padding-top:4px;border-top:1px dashed rgba(127,127,127,.2);">
                               ${mpCb('mp-evening-enabled', '晚间轻补领（纯HTTP不占手机）', mp.eveningClaimEnabled, '收白天手动听歌产生的待领取档位豆')}
                               ${mpWin('mp-evening-s', mp.eveningClaimWindowStart || '20:30', 'mp-evening-e', mp.eveningClaimWindowEnd || '21:00')}
                           </div>
                           <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:4px;">
                               <button type="button" class="btn btn-sm" style="font-size:.74rem;padding:.22rem .55rem;" onclick="app.runMiguPipeManual('claimAll', this)">立即全领一次</button>
                               <button type="button" class="btn btn-sm" style="font-size:.74rem;padding:.22rem .55rem;" onclick="app.runMiguPipeManual('catchup', this)" title="先读缺口，只播缺口部分，跑完自动全领">按缺口补播</button>
                               <button type="button" class="btn btn-sm" style="font-size:.74rem;padding:.22rem .55rem;" onclick="app.runMiguPipeManual('nightMain', this)" title="跑完整凌晨主体（国风听歌+视频+qsq/评论，耗时较长）">手动跑凌晨主体</button>
                           </div>
                       </div>
                       <div class="music-acc-auto-tip" id="mp-next-tip">下一次排程：${this.escapeHtml(mpNextText)}</div>
                   </div>`
                : '';

            // QQ 音乐卡片：听歌上报开关。QQ 扫码登录统一走卡片「QQ 扫码」入口，一次同时更新取链网页票与 App 上报票。
            // App 凭证只存 store 的 appSessionEnc（内含 p_skey），每 24h 服务端自动重换网页取链票与 159 位 App musickey。
            const prTxOn = !!(prCfg.sources && prCfg.sources.tx === true);
            const txSess = (this._qqAppSession && Array.isArray(this._qqAppSession.accounts) && this._qqAppSession.accounts[0]) || null;
            const txSessStatus = txSess
                ? (txSess.disabled
                    ? `已停用：${this.escapeHtml(txSess.disabledReason || '微信登录账号不支持上报（405）')}`
                    : (txSess.source === 'qr'
                        ? `已扫码绑定（musicid ${this.escapeHtml(txSess.musicid)}，用时自动换票${txSess.cachedKey ? '，当前 App key 有效' : ''}）`
                        : `已导入凭证（musicid ${this.escapeHtml(txSess.musicid)}，App key ${txSess.cachedKey ? '缓存有效' : '上报时自换'}）`))
                : '尚未扫码绑定（点卡片「QQ 扫码」一次即可同时完成取链登录与上报绑定，无需平板）';
            const txPlaybackSection = isTx
                ? `<div class="music-acc-section">
                       <div class="music-acc-section-title"><span>听歌上报 · QQ 音乐</span></div>
                       <div class="music-acc-auto-grid">
                           <label class="music-acc-auto-field music-acc-auto-field--switch"
                               title="需先点上方「QQ 扫码」授权。开启后用 QQ 账号取链播放满阈值时，成对发送听歌行为与最近播放记录">
                               <input type="checkbox" id="wy-playback-source-tx" ${prTxOn ? 'checked' : ''}
                                   onchange="app.saveNeteasePlaybackReport()"> 同步 QQ 听歌上报与最近播放
                           </label>
                           <label class="music-acc-auto-field" title="取链网页 Cookie 轻量保活间隔（小时，1~720，默认 48）。到期只发一次轻量网页搜索养会话活跃，不换票、不调登录接口">
                               取链保活间隔（小时）
                               <input type="number" id="tx-keepalive-hours" min="1" max="720" step="1" value="${typeof prCfg.txKeepaliveHours === 'number' ? prCfg.txKeepaliveHours : 48}" onchange="app.saveQqKeepaliveHours()">
                           </label>
                       </div>
                       <div class="music-acc-auto-tip">当前状态：<span id="qq-app-session-status">${txSessStatus}</span></div>
                       <div class="music-acc-auto-tip">用手机 QQ 点卡片上方「QQ 扫码」扫一扫授权一次：同时更新取链网页 Cookie 并绑定 App 上报票。取链票按上方间隔做一次轻量保活（网页 qm_keyst 实测寿命超 60 天，改完间隔立即生效），App 上报票缓存 48 小时、到期自动换出（不需要平板、不会顶掉平板登录）。<b>边界提示：ListeningMusicReport 属勋章点亮域，具体涨听歌报告时长、勋章进度还是绿钻任务请以 App 页面数字为准。</b></div>
                   </div>`
                : '';

            // 酷狗标准版卡片内的分平台开关：默认关，走 /playhistory/v1/upload_songs（App token）
            const prKgOn = !!(prCfg.sources && prCfg.sources.kg === true);
            const kugouPlaybackSection = isKg
                ? `<div class="music-acc-section">
                       <div class="music-acc-section-title"><span>听歌上报 · 酷狗标准版</span></div>
                       <div class="music-acc-auto-grid">
                           <label class="music-acc-auto-field music-acc-auto-field--switch"
                               title="需先点上方「扫码登录」绑定 App token。开启后用酷狗标准版账号取链播放满阈值时，上报到 /playhistory/v1/upload_songs">
                               <input type="checkbox" id="wy-playback-source-kg" ${prKgOn ? 'checked' : ''}
                                   onchange="app.saveNeteasePlaybackReport()"> 同步酷狗标准版听歌历史
                           </label>
                       </div>
                       <div class="music-acc-auto-tip">用手机酷狗「扫一扫」登录一次即可绑定 App token（网页 Cookie 的 t 不通用）。开启后，用本平台账号取链播放满 30 秒的歌会同步到酷狗标准版最近播放历史；不会领会员。</div>
                   </div>`
                : '';

            // 酷我卡片内的分平台开关：默认关，走 integralapi.kuwo.cn 每日听歌领金币时长上报
            const prKwOn = !!(prCfg.sources && prCfg.sources.kw === true);
            const kuwoPlaybackSection = isKw
                ? `<div class="music-acc-section">
                       <div class="music-acc-section-title"><span>听歌上报 · 酷我</span></div>
                       <div class="music-acc-auto-grid">
                           <label class="music-acc-auto-field music-acc-auto-field--switch"
                               title="开启后用酷我账号取链播放满阈值时，上报真实已播秒数到酷我「每日听歌领金币」">
                               <input type="checkbox" id="wy-playback-source-kw" ${prKwOn ? 'checked' : ''}
                                   onchange="app.saveNeteasePlaybackReport()"> 同步酷我听歌时长
                           </label>
                       </div>
                       <div class="music-acc-auto-tip">用本平台酷我账号取链播放满 30 秒的歌会按 60 秒分片同步到酷我「每日听歌领金币」任务；不会领会员。</div>
                   </div>`
                : '';

            // 酷我卡片内的免费畅听设置区：三本账 + 唯一闸门（先读 info，有免费时长就停）
            const kwFree = this._kwFreeMode || {};
            const kwFreeReport = this._kwFreeModeReport || {};
            const kwFreeToday = kwFreeReport.today || {};
            const kwFreeEnabled = kwFree.enabled === true;
            const kwFreeSection = isKw
                ? `<div class="music-acc-section">
                       <div class="music-acc-section-title">
                           <span>免费畅听 · 酷我</span>
                           <span class="music-acc-section-sub" id="kw-free-summary" style="display:none;"></span>
                       </div>
                       <div class="music-acc-auto-tip" style="margin-bottom:0.6rem;">
                           三本账互不通用：<br>
                           · <b>歌曲(freemium)</b>：会员歌曲免费畅听 30 分钟/次（每日上限 99 次，默认勾选）。只对「会员歌曲」有效，不解锁听书/儿童/漫剧。<br>
                           · <b>听书(cyp)</b>：App 端「听书体验会员」30 分钟/次（50 次/天，默认关）。实测<b>对 lxserver 接口取链无增益</b>，也不解锁 App 内尾部超级会员付费集（如仙逆 2299 集）；仅手机 App 需要时手动勾。<br>
                           · <b>广告(music)</b>：App 看广告畅听账 30 分钟/次（20 次/天，默认关）。协议直领发放不稳（可能扣次数不给时长或首次给整天），主要需手机 App 刷广告。<br>
                           · <b>有声书取链提示</b>：lxserver 酷我有声书完整版已改为直接带 loginUid 取链（已上线），不再需要靠领 cyp 解锁。
                       </div>
                       <div class="music-acc-auto-grid">
                           <label class="music-acc-auto-field music-acc-auto-field--switch"
                               title="自动领取总开关。默认关；开启后按所选模式触发，且始终遵循「先读 info，还有免费时长就停」这道闸">
                               <input type="checkbox" id="kw-free-enabled" ${kwFreeEnabled ? 'checked' : ''}
                                   onchange="app.saveKuwoFreeMode()"> 自动领取免费畅听时长
                           </label>
                           <label class="music-acc-auto-field music-acc-auto-field--switch"
                               title="勾选 = 启用这本账：手动「立即领取」和定时轮都会对勾选的账本逐本领取；按需路径在取链缺权限时也只对勾选账本触发">
                               <input type="checkbox" id="kw-free-lane-freemium" ${kwFree.lanes?.freemium !== false ? 'checked' : ''}
                                   onchange="app.saveKuwoFreeMode()"> 歌曲(freemium)·30分×99次
                           </label>
                           <label class="music-acc-auto-field music-acc-auto-field--switch"
                               title="App 端听书体验会员 30 分钟/次（实测对接口取链无增益，不解锁 lxserver 有声书完整版，默认关，仅建议手机端需要时勾选）">
                               <input type="checkbox" id="kw-free-lane-cyp" ${kwFree.lanes?.cyp === true ? 'checked' : ''}
                                   onchange="app.saveKuwoFreeMode()"> 听书(cyp)·30分×50次
                           </label>
                           <label class="music-acc-auto-field music-acc-auto-field--switch"
                               title="App 广告畅听账，发放不稳（首发整天、后续 singleTime=0 仍扣次数），默认关">
                               <input type="checkbox" id="kw-free-lane-music" ${kwFree.lanes?.music === true ? 'checked' : ''}
                                   onchange="app.saveKuwoFreeMode()"> 广告(music)·30分×20次
                           </label>
                           <label class="music-acc-auto-field">触发模式
                               <select id="kw-free-mode" onchange="app.saveKuwoFreeMode()">
                                   <option value="ondemand" ${kwFree.mode === 'ondemand' ? 'selected' : ''}>按需（取链非会员时）</option>
                                   <option value="schedule" ${kwFree.mode === 'schedule' ? 'selected' : ''}>定时（每天 startHour 一轮）</option>
                                   <option value="both" ${kwFree.mode === 'both' ? 'selected' : ''}>两者都开</option>
                               </select>
                           </label>
                           <label class="music-acc-auto-field" title="手动点一次或定时到点，对每本勾选账本连续领取的次数；第 2 次起跳过「有免费时长就停」闸，但每日上限/最短间隔仍生效">
                               每次领取次数（每本账）
                               <input type="number" id="kw-free-claims-per-run" min="1" max="20" step="1" value="${typeof kwFree.claimsPerRun === 'number' ? kwFree.claimsPerRun : 1}"
                                   onchange="app.saveKuwoFreeMode()">
                           </label>
                           <label class="music-acc-auto-field" title="每日上限（按三本账分别计）：0=不限">每日上限（0=不限，按账分计）
                               <input type="number" id="kw-free-daily-max" min="0" max="99" step="1" value="${typeof kwFree.dailyMax === 'number' ? kwFree.dailyMax : 0}"
                                   onchange="app.saveKuwoFreeMode()">
                           </label>
                           <label class="music-acc-auto-field">最短间隔（秒）
                               <input type="number" id="kw-free-min-gap" min="5" max="3600" step="5" value="${typeof kwFree.minGapSeconds === 'number' ? kwFree.minGapSeconds : 60}"
                                   onchange="app.saveKuwoFreeMode()">
                           </label>
                           <label class="music-acc-auto-field">定时开始时间
                               <select id="kw-free-start-hour" onchange="app.saveKuwoFreeMode()">
                                   ${Array.from({ length: 24 }, (_, h) => `<option value="${h}" ${kwFree.startHour === h ? 'selected' : ''}>${String(h).padStart(2, '0')}:00</option>`).join('')}
                               </select>
                           </label>
                           <label class="music-acc-auto-field" title="定时起跑在开始时间基础上随机偏移 0~N 秒（仿概念版随机化，避免每天整点准点连打）；0=不偏移">
                               定时随机偏移上限（秒）
                               <input type="number" id="kw-free-start-jitter" min="0" max="3600" step="30" value="${typeof kwFree.startJitterMaxSeconds === 'number' ? kwFree.startJitterMaxSeconds : 0}"
                                   onchange="app.saveKuwoFreeMode()">
                           </label>
                           <label class="music-acc-auto-field" title="0=过闸一次就停；填 N 则定时路径循环补到剩余时长 ≥ N 小时">
                               定时补到（小时，0=一次）
                               <input type="number" id="kw-free-target-hours" min="0" max="720" step="1" value="${typeof kwFree.targetHours === 'number' ? kwFree.targetHours : 0}"
                                   onchange="app.saveKuwoFreeMode()">
                           </label>
                           <label class="music-acc-auto-field" title="剩余免费听时长 ≥ 这个小时数就不再自动领（0=不看剩余，每轮都补）">
                               剩余 ≥N 小时不领（0=不看）
                               <input type="number" id="kw-free-min-remain" min="0" max="720" step="1" value="${typeof kwFree.minRemainHours === 'number' ? kwFree.minRemainHours : 20}"
                                   onchange="app.saveKuwoFreeMode()">
                           </label>
                           <label class="music-acc-auto-field" title="定时路径多账号之间的随机错峰下限（秒），防同 IP 短时连打被风控">
                               账号错峰最短（秒）
                               <input type="number" id="kw-free-gap-min" min="5" max="3600" step="5" value="${typeof kwFree.accountGapMinSeconds === 'number' ? kwFree.accountGapMinSeconds : 60}"
                                   onchange="app.saveKuwoFreeMode()">
                           </label>
                           <label class="music-acc-auto-field" title="定时路径多账号之间的随机错峰上限（秒），与下限构成随机区间">
                               账号错峰最长（秒）
                               <input type="number" id="kw-free-gap-max" min="5" max="3600" step="5" value="${typeof kwFree.accountGapMaxSeconds === 'number' ? kwFree.accountGapMaxSeconds : 600}"
                                   onchange="app.saveKuwoFreeMode()">
                           </label>
                       </div>
                       <div class="music-acc-auto-actions">
                           <button type="button" class="btn-primary" onclick="app.claimKuwoFreeModeNow(this)">立即领取</button>
                           <button type="button" class="btn-secondary" onclick="app.loadKuwoFreeMode()">刷新三本账</button>
                       </div>
                       <div class="music-acc-auto-tip" id="kw-free-state">${kwFreeToday.count ? `今日已领 ${kwFreeToday.count} 次 · ` : ''}点「立即领取」= 对勾选的账本各连领「每次领取次数」次；每本账第 1 次有免费时长就停，连领的第 2 次起跳过该闸但每日上限/最短间隔仍生效。</div>
                       <div class="music-acc-last-round" id="kw-free-last-round" style="display:none;"></div>
                   </div>`
                : '';

            const meta = a.configured
                ? `${ageText || '已保存 Cookie'}${isMg ? ' · 每小时自动保温' : (isTx ? ' · 定期轻量保活' : '')}`
                : '尚未配置 Cookie';
            const metaTitle = a.configured
                ? `已保存 ${a.cookieLength} 字符（${this.escapeHtml(a.cookiePreview)}）${ageText ? ` · ${ageText}` : ''}`
                : '尚未填写 Cookie';
            const verifyMsg = v.message && (a.health === 'expired' || a.health === 'structural')
                ? `<div class="music-acc-row-meta" style="color:#dc2626;">${this.escapeHtml(v.message)}</div>`
                : '';
            const vipLine = isKglite
                ? `<div class="music-acc-vip" id="music-acc-vip-kglite">${items.length ? '' : '登录后可查看概念版会员'}</div>`
                : '';
            const smsOpt = a.smsLogin || null;
            const smsCaptchaRow = (smsOpt && smsOpt.captcha)
                ? `<div class="music-acc-sms-row">
                       <img id="music-acc-sms-cap-img-${a.id}" alt="图形验证码" style="display:none;height:34px;width:100px;object-fit:contain;background:#fff;border-radius:6px;border:1px solid rgba(148,163,184,.35);">
                       <input type="text" id="music-acc-sms-cap-${a.id}" maxlength="8" placeholder="图形验证码答案" inputmode="numeric">
                       <button type="button" class="btn-secondary" onclick="app.reloadMusicAccountCaptcha('${a.id}')">换一张</button>
                   </div>`
                : '';
            const smsTip = (smsOpt && smsOpt.captcha)
                ? `输入${this.escapeHtml(a.name)}绑定的手机号，先看图形验证码再收短信。咪咕会先验证图形码，填错了要换一张重来。
                   登录成功后凭据自动保存，与手工粘贴 Cookie 等价；列表里已有这个号就直接更新那条，没见过的号才追加成备号。`
                : `输入酷狗账号绑定的手机号，短信验证码登录后凭据自动保存（与扫码等价）。
                   列表里已有这个号就直接更新那一条；没见过的号才追加成备号，不会顶掉主账号。`;
            const smsPanel = smsOpt
                ? `<div class="music-acc-editor" id="music-acc-sms-${a.id}" style="display:none;"
                       data-append="${items.length ? '1' : ''}" data-captcha="${smsOpt.captcha ? '1' : '0'}">
                       <div class="music-acc-editor-tip">${smsTip}</div>
                       ${smsCaptchaRow}
                       <div class="music-acc-sms-row">
                           <input type="tel" id="music-acc-sms-mobile-${a.id}" maxlength="11" placeholder="11 位手机号" inputmode="numeric">
                           <button type="button" class="btn-secondary" onclick="app.sendMusicAccountSms('${a.id}')">发送验证码</button>
                       </div>
                       <div class="music-acc-sms-row">
                           <input type="text" id="music-acc-sms-code-${a.id}" maxlength="8" placeholder="短信验证码" inputmode="numeric">
                           <button type="button" class="btn-primary" onclick="app.submitMusicAccountSms('${a.id}')">登录</button>
                           <button type="button" class="btn-secondary" onclick="app.editMusicAccountSms('${a.id}')">取消</button>
                       </div>
                   </div>`
                : '';

            const footerLoginBtns = [
                ...(a.qrLogins || []).map(q =>
                    `<button type="button" class="btn-primary music-acc-qr-btn" onclick="app.startMusicAccountQR('${a.id}','${q.driver}')">${this.escapeHtml(q.label)}</button>`
                ),
                smsOpt
                    ? `<button type="button" class="btn-secondary" onclick="app.toggleAccEditor('sms', '${a.id}')">${isKglite ? '短信登录' : this.escapeHtml(smsOpt.label || '手机号登录')}</button>`
                    : '',
            ].join('');

            const settingsKey = `settings_${a.id}`;
            const drawerTipMap = {
                wy: '每日福利、自动听歌与网易云上报在此配置。备号同样默认参与福利/听歌，可在下方单账号差异化设置里按号关闭；听歌后续号错峰 8~15 分钟。',
                kglite: '自动领 VIP 覆盖主号与全部备号（号间间隔见下方），登录态续期按每号 6~8 天随机错峰执行，多号至少隔 4 小时。',
                tx: 'QQ 取链票按设定间隔做轻量搜索保活（所有号都保活，多号随机隔 10~45 秒）；App 上报票扫码一次自动换票。',
                mg: '咪咕 pacmtoken 约 2 小时有效，系统每 60 分钟对所有主备号做一次主动保温（号间随机隔 10~45 秒）。',
            };
            const drawerTip = drawerTipMap[a.id] || '长期有效票平台：不做多余心跳（防风控），平台轮换新值时自动接住写回。';
            const settingsInner = [
                autoSection,
                neteaseBenefitsSection,
                neteaseListeningSection,
                wyPlaybackSection,
                kglitePlaybackSection,
                miguPlaybackSection,
                kgCheckInSection,
                kgH5ClaimSection,
                kgRedCardSection,
                mgBeanSection,
                mgDailyTaskSection,
                mgPipeSection,
                txPlaybackSection,
                kugouPlaybackSection,
                kuwoPlaybackSection,
                kwFreeSection,
            ].filter(Boolean).join('');
            const settingsDrawer = settingsInner || a.configured ? `
                <div class="${foldBarCls(settingsKey)}" id="acc-fold-bar-${settingsKey}" onclick="app.toggleAccFold('${settingsKey}', this)">
                    <span>自动与保活设置</span>
                    <span class="music-acc-fold-right">
                        <span class="music-acc-fold-summary" id="acc-fold-summary-${settingsKey}">${this.escapeHtml(this._settingsShortSummary(a, prCfg))}</span>
                        <span class="music-acc-chev">▾</span>
                    </span>
                </div>
                <div id="acc-fold-${settingsKey}" class="music-acc-fold-body"${foldBodyStyle(settingsKey)}>
                    <div class="music-acc-fold-tip">${this.escapeHtml(drawerTip)}</div>
                    ${settingsInner}
                    ${a.configured ? `<div style="margin-top:10px;padding-top:8px;border-top:1px dashed rgba(148,163,184,.18);display:flex;justify-content:flex-end;">
                        <button type="button" class="btn-secondary" style="font-size:.76rem;color:#ef4444;" onclick="app.clearMusicAccount('${a.id}')">清除该平台全部账号</button>
                    </div>` : ''}
                </div>` : '';

            return `
            <div class="music-acc-item ${a.configured ? 'is-configured' : ''}" data-platform="${a.id}">
                <div class="music-acc-item-head">
                    <span class="music-acc-dot" style="background:${a.configured ? a.color : '#9ca3af'}"></span>
                    <span class="music-acc-name">${this.escapeHtml(a.name)}</span>
                    ${items.length > 1 ? `<span class="music-acc-sub-pill">${items.length} 个号</span>` : ''}
                    <span class="music-acc-head-right" title="${metaTitle}${meta ? ' · ' + this.escapeHtml(meta) : ''}">
                        <span class="music-acc-status ${statusClass}">${statusText}</span>
                    </span>
                </div>
                ${verifyMsg}
                ${accountsSection}
                ${settingsDrawer}
                <div class="music-acc-actions music-acc-actions--main">
                    ${footerLoginBtns}
                    <button type="button" class="btn-secondary" onclick="app.editMusicAccount('${a.id}')">填 Cookie</button>
                    <button type="button" class="btn-secondary" onclick="app.toggleAccFold('${settingsKey}', document.getElementById('acc-fold-bar-${settingsKey}'))">设置 ▾</button>
                    <button type="button" class="music-acc-help-dot music-acc-inline-help" title="按钮说明与 Cookie 获取帮助"
                        onclick="app.showMusicAccountHelpMenu(this, '${a.id}')">?</button>
                </div>
                ${vipLine}
                ${smsPanel}
                <div class="music-acc-editor" id="music-acc-editor-${a.id}" style="display:none;" data-append="">
                    <div class="music-acc-editor-tip">
                        这几种内容都能直接粘进来，服务器会自动识别：<code>Cookie:</code> 请求头整行、cURL 命令、
                        Netscape 的 <code>cookie.txt</code>、Cookie-Editor 导出的 JSON。
                    </div>
                    <textarea placeholder="粘贴 Cookie 请求头，或 cURL 命令，或直接导入 cookie.txt 文件…"></textarea>
                    <input type="text" class="music-acc-label-input input-field" maxlength="32"
                        placeholder="备注名（可选，如「小号 A / 家人的号」），留空按序号显示">
                    <div class="music-acc-actions" style="margin-top:.5rem;">
                        <button type="button" class="btn-primary" onclick="app.saveMusicAccount('${a.id}')">保存</button>
                        <label class="btn-secondary music-acc-file-btn">
                            导入 cookie.txt
                            <input type="file" accept=".txt,.json,text/plain,application/json"
                                onchange="app.importMusicAccountFile('${a.id}', this)">
                        </label>
                        <button type="button" class="btn-secondary" onclick="app.editMusicAccount('${a.id}')">取消</button>
                    </div>
                </div>
            </div>`;
        }).join('') + banner;

        // 概念版会员状态要额外打一次接口才知道，渲染后补上（不阻塞列表出现）
        void this.loadKugouLiteVip();
        // 酷我免费畅听：三本账状态回填
        void this.loadKuwoFreeMode();
        // 酷狗标准版签到：资格回填
        void this.loadKugouStdCheckIn().then(() => this.renderKgStdAccountTips());
        // 咪咕 AI豆兑换：攒豆状态回填
        void this.loadMiguAiBean().then(() => this.renderMgAccountTips());
        // 网易云福利配置与自动听歌设置回填（无对应卡片时直接返回）
        void this.loadNeteaseBenefitsConfig();
        void this.loadNeteaseListening();
        this._syncShortFoldSummaries();
    }

    /** 通用折叠抽屉开关：只切 display 与箭头状态，不触发整卡重渲染（防止未保存表单被冲掉） */
    toggleAccFold(key, barEl) {
        if (!this._accFold) this._accFold = {};
        const open = !this._accFold[key];
        this._accFold[key] = open;
        const body = document.getElementById(`acc-fold-${key}`);
        if (body) body.style.display = open ? '' : 'none';
        const bar = barEl || document.getElementById(`acc-fold-bar-${key}`);
        if (bar) bar.classList.toggle('is-open', open);
    }

    /** 展开某平台的「备号（N）」折叠条：新增备号后必须展开，否则新号藏在收起区里，看上去像没加上 */
    _expandBackupFold(platform) {
        if (!platform) return;
        if (!this._accFold) this._accFold = {};
        this._accFold[`backups_${platform}`] = true;
    }

    /** 卡片「自动与保活设置」折叠条上常驻的精简摘要（收起也能一眼看懂配置状态） */
    _settingsShortSummary(a, prCfg) {
        const onNames = { wy: '网易', kglite: '概念', mg: '咪咕', tx: 'QQ' };
        const src = (prCfg && prCfg.sources) || {};
        const prOn = prCfg && prCfg.enabled !== false && (a.id === 'wy' ? src.wy !== false : src[a.id] === true);
        if (a.id === 'wy') {
            const ben = this._wyBenefits || {};
            const lst = this._wyListening || {};
            return `福利${ben.enabled !== false ? '开' : '关'} · 听歌${lst.enabled === true ? '开' : '关'} · 上报${prOn ? '开' : '关'}`;
        }
        if (a.id === 'kglite') {
            const auto = this._kgliteAuto || {};
            const tr = this._kgliteTokenRefresh || {};
            return `领VIP${auto.autoClaim === false ? '关' : '开'} · 续期${tr.enabled === false ? '关' : '开'} · 上报${prOn ? '开' : '关'}`;
        }
        if (a.id === 'tx') {
            const h = (prCfg && prCfg.txKeepaliveHours) || 48;
            return `保活 ${h}h · 上报${prOn ? '开' : '关'}`;
        }
        if (a.id === 'mg') {
            const bean = (this._mgAiBean || {}).config || {};
            return `AI豆${bean.enabled === true ? '开' : '关'} · 保温1h · 上报${prOn ? '开' : '关'}`;
        }
        if (a.id === 'kw') {
            const f = this._kwFreeMode || {};
            return `畅听${f.enabled === true ? '开' : '关'} · 每次${f.claimsPerRun || 1}次 · 上报${prOn ? '开' : '关'}`;
        }
        return `${onNames[a.id] ? '' : ''}长效票 · 被动轮换接住`;
    }

    /** 备号折叠条上的常驻摘要：收起也能知道备号今日任务与异常状态 */
    _backupFoldSummary(a, backupItems) {
        if (!backupItems.length) return a.configured ? '暂无备号' : '可添加 1~多个备号';
        const n = backupItems.length;
        const bad = backupItems.filter(it => it.health === 'expired').length;
        const stale = backupItems.filter(it => it.health === 'stale' || it.health === 'unchecked').length;
        let taskPart = '';
        if (a.id === 'wy') {
            const data = this._lastAccountData || {};
            const lToday = ((data.neteaseListeningReport || {}).today || {});
            const lYesterday = ((data.neteaseListeningReport || {}).yesterday || {});
            const target = Number(data.neteaseListening?.dailyTarget || this._wyListening?.dailyTarget || 20) || 20;
            let done = 0, sumP = 0, sumT = 0;
            backupItems.forEach(it => {
                const h = lToday[it.id] || lYesterday[it.id];
                const p = Number(h?.played) || 0;
                const t = Number(h?.target) || target;
                sumP += Math.min(p, t); sumT += t;
                if (p >= t) done++;
            });
            const benToday = ((data.neteaseBenefitsReport || data.neteaseBenefitsState || {}).today || {});
            const benOk = backupItems.filter(it => benToday[it.id] && benToday[it.id].results && !Object.values(benToday[it.id].details || {}).some(d => d.status === 'fail')).length;
            taskPart = `听歌 ${sumP}/${sumT} · 福利 ${benOk}/${n}`;
        } else if (a.id === 'kglite') {
            const report = (this._kgliteLastVip && this._kgliteLastVip.claimReport) || {};
            const tMap = {};
            (((report.today || {}).accounts) || []).forEach(x => { if (x && x.id) tMap[x.id] = x; });
            const full = backupItems.filter(it => tMap[it.id] && (tMap[it.id].adExhausted || Number(tMap[it.id].gainedHours) >= 24)).length;
            taskPart = full === n ? `今日已领满（${full}/${n}）` : `今日领满 ${full}/${n}`;
        } else {
            taskPart = stale ? `${n - stale} 正常 · ${stale} 待复查` : (bad ? `${bad} 个已失效` : `${n} 个登录正常`);
        }
        if (bad) taskPart += ` · ${bad} 失效`;
        return `${n} 个 · ${taskPart}`;
    }

    /** 同步所有卡片备号折叠条摘要（不重建卡片 DOM） */
    _syncBackupFoldSummaries() {
        (this._lastMusicAccounts?.accounts || []).forEach(a => {
            if (!a.accounts || !a.accounts.length) return;
            const bar = document.querySelector(`[data-platform="${a.id}"] .music-acc-fold-bar`);
            if (!bar) return;
            const sumEl = bar.querySelector('.music-acc-fold-summary');
            if (sumEl) sumEl.textContent = this._backupFoldSummary(a, a.accounts.filter(it => !it.primary));
        });
    }

    /** 卡片右上角帮助菜单：合并按钮说明与 Cookie 获取指南 */
    showMusicAccountHelpMenu(btn, platform) {
        if (btn) btn.blur();
        this._openAccPop(btn, [
            { plain: true, label: '底部按钮操作「主账号」：扫码/短信登录或填 Cookie 都是替换主号凭据；「设置 ▾」展开自动任务。' },
            { plain: true, label: '账号行右侧「验证 / ⋯」只针对那一行账号；「⋯」里可设为主号、单独续期或删除。' },
            { plain: true, label: '备号平时静置不占在线，跑任务与保温时短暂上线，号间自动错峰。' },
            { label: `查看 ${platform} 如何获取 Cookie →`, onClick: () => this.openMusicAccountGuide(platform) },
        ]);
    }

    /** 底部「短信登录 / 填 Cookie」展开编辑器（默认更新主账号，与主扫码按钮一致） */
    toggleAccEditor(kind, platform) {
        if (kind === 'sms') this.editMusicAccountSms(platform, '');
        else this.editMusicAccount(platform, '');
    }

    /** 底部「连接与书库服务」合并面板展开/收起 */
    toggleConnServices(forceOpen) {
        const body = document.getElementById('conn-services-body');
        const btn = document.getElementById('conn-services-toggle-btn');
        if (!body) return;
        const open = typeof forceOpen === 'boolean' ? forceOpen : body.style.display === 'none';
        body.style.display = open ? '' : 'none';
        if (btn) btn.textContent = open ? '收起 ▴' : '管理 ▾';
        if (open && !(this._tingNasCache || []).length) void this.refreshTingNas();
    }

    /** 点「＋ 添加 NAS」或「编辑」才展开表单；平时隐藏 */
    openTingNasAddForm() {
        this.cancelTingNasEdit();
        const box = document.getElementById('ting-nas-form-box');
        if (box) box.style.display = '';
    }

    /** 账号列表折叠 / 展开（多号平台列表太长时用；状态存在内存里，重渲染后仍然保持） */
    toggleMusicAccountList(platform) {
        if (!this._accExpand) this._accExpand = {};
        this._accExpand[platform] = !this._accExpand[platform];
        // 折叠状态影响渲染结果，直接重渲染一次（数据没变，不用再请求接口）
        if (this._lastMusicAccounts) {
            this.renderMusicAccounts(this._lastMusicAccounts.accounts, this._lastMusicAccounts.health);
        } else {
            void this.refreshMusicAccounts();
        }
    }

    /** 间隔区间的人话展示：整分钟就给「1~10 分钟」，否则给「10~100 秒」 */
    _gapText(min, max) {
        const lo = Number.isFinite(min) ? Math.max(0, Math.floor(min)) : 60;
        const hi = Number.isFinite(max) ? Math.max(lo, Math.floor(max)) : Math.max(lo, 600);
        const asMin = (n) => n >= 60 && n % 60 === 0;
        if (lo === hi) return asMin(lo) ? `${lo / 60} 分钟` : `${lo} 秒`;
        return asMin(lo) && asMin(hi) ? `${lo / 60}~${hi / 60} 分钟` : `${lo}~${hi} 秒`;
    }

    /** 概念版「自动领会员」设置区的展开 / 收起（表单常驻 DOM，只切 display） */
    toggleKugouLiteAuto() {
        this._kgliteAutoOpen = !this._kgliteAutoOpen;
        const body = document.getElementById('kglite-auto-body');
        const btn = document.getElementById('kglite-auto-toggle');
        if (body) body.style.display = this._kgliteAutoOpen ? '' : 'none';
        if (btn) btn.textContent = this._kgliteAutoOpen ? '收起 ▴' : '设置 ▾';
        // 展开时表单里「开始时间/轮数/账号间隔/阈值」全都看得见，摘要再说一遍是重复 → 隐藏；
        // 收起时反过来，靠摘要一眼看配置，顺手按当前表单值刷一次，免得显示的是没保存前的旧值。
        const summaryEl = document.getElementById('kglite-auto-summary');
        if (summaryEl) {
            summaryEl.style.display = '';
            if (!this._kgliteAutoOpen) this.refreshKugouLiteAutoSummary();
        }
    }

    /** 通用小浮层：贴着按钮弹出，点外部 / 滚动 / 缩放都关闭。菜单项用函数引用，不拼 inline onclick */
    _openAccPop(anchor, items) {
        this.closeAccPop();
        if (!items || !items.length) return;

        const pop = document.createElement('div');
        pop.className = 'music-acc-pop';
        items.forEach(it => {
            // plain 条目渲染成纯文本说明（用于「?」帮助气泡），不响应点击
            if (it.plain) {
                const d = document.createElement('div');
                d.className = 'music-acc-pop-item music-acc-pop-plain';
                d.textContent = it.label;
                pop.appendChild(d);
                return;
            }
            const b = document.createElement('button');
            b.type = 'button';
            b.className = 'music-acc-pop-item' + (it.danger ? ' is-danger' : '');
            b.textContent = it.label;
            b.onclick = (e) => {
                e.stopPropagation();
                this.closeAccPop();
                try { it.onClick(); } catch (err) { console.error(err); }
            };
            pop.appendChild(b);
        });
        document.body.appendChild(pop);

        // 先渲染再量尺寸：默认贴按钮下方，放不下就翻到上方，左右也夹在视口内
        const r = anchor.getBoundingClientRect();
        const h = pop.offsetHeight;
        const w = pop.offsetWidth;
        let top = r.bottom + 4;
        if (top + h > window.innerHeight - 8) top = Math.max(8, r.top - h - 4);
        let left = Math.min(r.left, window.innerWidth - w - 8);
        if (left < 8) left = 8;
        pop.style.top = `${top}px`;
        pop.style.left = `${left}px`;

        this._accPopEl = pop;
        this._accPopAnchor = anchor;
        this._accPopOnDoc = (e) => {
            if (pop.contains(e.target) || anchor.contains(e.target)) return;
            this.closeAccPop();
        };
        this._accPopOnScroll = () => this.closeAccPop();
        // 延后一拍再挂监听，避免被本次点击立刻关掉
        setTimeout(() => {
            if (!this._accPopEl) return;
            document.addEventListener('click', this._accPopOnDoc, true);
            window.addEventListener('scroll', this._accPopOnScroll, true);
            window.addEventListener('resize', this._accPopOnScroll, true);
        }, 0);
    }

    closeAccPop() {
        if (this._accPopOnDoc) document.removeEventListener('click', this._accPopOnDoc, true);
        if (this._accPopOnScroll) {
            window.removeEventListener('scroll', this._accPopOnScroll, true);
            window.removeEventListener('resize', this._accPopOnScroll, true);
        }
        this._accPopOnDoc = null;
        this._accPopOnScroll = null;
        this._accPopAnchor = null;
        if (this._accPopEl && this._accPopEl.parentNode) this._accPopEl.parentNode.removeChild(this._accPopEl);
        this._accPopEl = null;
    }

    /** 账号行右侧「⋯」：把不常用的操作收起来，一行只留「验证」 */
    openMusicAccountMenu(ev, btn, platform, itemId) {
        if (ev) { ev.preventDefault(); ev.stopPropagation(); }
        const data = this._lastMusicAccounts || {};
        const platformData = (data.accounts || []).find(a => a.id === platform) || {};
        const it = (platformData.accounts || []).find(i => i.id === itemId) || {};

        const items = [];
        if (platform === 'kglite') {
            items.push({ label: '领取 VIP', onClick: () => this.claimKugouLiteVip(btn, itemId) });
            items.push({ label: '续期这个号登录态', onClick: () => this.refreshSingleKugouLiteToken(btn, itemId, it.label) });
        }
        if (!it.primary) {
            items.push({ label: '设为主账号', onClick: () => this.setPrimaryMusicAccount(platform, itemId) });
        }
        items.push({ label: '改备注名', onClick: () => this.renameMusicAccount(platform, itemId) });
        items.push({ label: '验证这个号', onClick: () => this.verifyMusicAccount(platform, false, itemId) });
        items.push({ label: '删除这个号', danger: true, onClick: () => this.removeMusicAccountItem(platform, itemId) });

        this._openAccPop(btn, items);
    }

    /** 在账号「⋯」菜单里只续这一个账号的登录态（含备号） */
    async refreshSingleKugouLiteToken(btn, itemId, label) {
        if (!itemId) return;
        showInfo(`正在续期「${label || '账号'}」的登录态…`);
        try {
            const res = await this.request('/api/music/accounts/kglite/refresh-token', {
                method: 'POST',
                body: JSON.stringify({ itemId })
            });
            const d = res?.data || {};
            const list = d.accounts || [];
            if (d.halted) showInfo(d.halted);
            else list.forEach(x => x.ok ? showSuccess(`${x.label}：${x.message}`) : showError(`${x.label}：${x.message}`));
            await this.loadKugouLiteVip();
        } catch (e) {
            showError(`续期失败：${e.message || e}`);
        }
    }

    /** 底部按钮行的「?」：解释这排按钮和「＋ 账号」的区别，防止操作错目标 */
    showMusicAccountActionsHelp(btn) {
        if (btn) { btn.blur(); }
        this._openAccPop(btn, [
            { plain: true, label: '底部这一排按钮操作的是「当前主账号」：' },
            { plain: true, label: '· 扫码/短信登录 → 重新登录并替换主账号 Cookie（号失效时用）' },
            { plain: true, label: '· 填 Cookie → 手工粘贴覆盖主账号 Cookie' },
            { plain: true, label: '· 设置 ▾ → 展开/收起本卡的自动任务与上报设置' },
            { plain: true, label: '· 验证（账号行）→ 校验该账号是否有效、是否会员' },
            { plain: true, label: '备号标签「备」：平时静置不占在线，跑每日任务、保温与巡检时短暂上线。' },
            { plain: true, label: '想加新号请展开「备号（N）」折叠条点「＋ 添加备号」，不会动主号。' },
        ]);
    }

    /** 「＋ 账号 ▾」：扫码 / 手机号 / 粘贴 Cookie 都从这里进，卡片不再占两行大按钮 */
    openMusicAccountAddMenu(ev, btn, platform) {
        if (ev) { ev.preventDefault(); ev.stopPropagation(); }
        const data = this._lastMusicAccounts || {};
        const platformData = (data.accounts || []).find(a => a.id === platform) || {};

        const items = (platformData.qrLogins || []).map(q => ({
            label: q.label,
            onClick: () => this.startMusicAccountQR(platform, q.driver, 'append'),
        }));
        if (platformData.smsLogin) {
            items.push({
                label: platformData.smsLogin.label || '手机号登录',
                onClick: () => this.editMusicAccountSms(platform, 'append')
            });
        }
        items.push({ label: '粘贴 Cookie', onClick: () => this.editMusicAccount(platform, 'append') });

        this._openAccPop(btn, items);
    }

    /** 巡检设置回填（下拉选项只生成一次，避免每次重渲染都重建 DOM） */
    fillMusicAccountCheckSchedule(state) {
        const hoursEl = document.getElementById('music-acc-check-hours');
        const hourSel = document.getElementById('music-acc-check-hour');
        const nextEl = document.getElementById('music-acc-check-next');
        const enabledEl = document.getElementById('music-acc-check-enabled');
        if (hourSel && !hourSel.dataset.filled) {
            hourSel.innerHTML = Array.from({ length: 24 }, (_, h) =>
                `<option value="${h}">${String(h).padStart(2, '0')}:00</option>`).join('');
            hourSel.dataset.filled = '1';
        }
        const d = state || {};
        const enabled = d.enabled !== false;
        if (enabledEl) enabledEl.checked = enabled;
        // 关掉自动巡检时，把节奏控件置灰：让人一眼看出「设置了也不会跑」，避免以为改了就生效
        for (const el of [hoursEl, hourSel]) {
            if (el) el.disabled = !enabled;
        }
        if (hoursEl && document.activeElement !== hoursEl) hoursEl.value = d.intervalHours || 72;
        if (hourSel) hourSel.value = String(typeof d.hour === 'number' ? d.hour : 3);
        if (nextEl) {
            if (!enabled) {
                nextEl.textContent = '自动巡检已关闭（失效靠取链失败当场复核 + 手动「立即检查」发现）';
            } else if (d.nextRunAt) {
                const t = new Date(d.nextRunAt).toLocaleString('zh-CN', {
                    hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'
                });
                nextEl.textContent = `下一轮巡检：${t}`;
            } else if (d.running) {
                nextEl.textContent = '巡检进行中…';
            } else {
                nextEl.textContent = '巡检未排程（服务端刚启动时为「90 秒后补查陈旧账号」）';
            }
        }
    }

    /** 切换自动巡检开关后立刻保存（用户勾一下就该生效，不该再点保存） */
    async toggleMusicAccountAutoCheck(enabled) {
        try {
            const res = await this.request('/api/music/accounts/config', {
                method: 'POST',
                body: JSON.stringify({ healthCheckEnabled: !!enabled })
            });
            this.fillMusicAccountCheckSchedule((res && res.data && res.data.healthCheck) || { enabled: !!enabled });
            showSuccess(enabled ? '已开启自动巡检' : '已关闭自动巡检，失效将由取链失败当场复核与手动检查发现');
        } catch (e) {
            showError(`保存失败：${e.message}`);
        }
    }

    /** 保存巡检节奏（定点小时 + 最小间隔），服务端会立刻重排定时器 */
    async saveMusicAccountCheckSchedule() {
        const hoursEl = document.getElementById('music-acc-check-hours');
        const hourSel = document.getElementById('music-acc-check-hour');
        try {
            const res = await this.request('/api/music/accounts/config', {
                method: 'POST',
                body: JSON.stringify({
                    checkHours: hoursEl ? Number(hoursEl.value) : undefined,
                    checkHour: hourSel ? Number(hourSel.value) : undefined
                })
            });
            this.fillMusicAccountCheckSchedule((res && res.data && res.data.healthCheck) || null);
            showSuccess('已保存，巡检按新节奏执行');
        } catch (e) {
            showError(`保存失败：${e.message}`);
        }
    }

    /** 改账号备注名（多账号时靠它区分「小号 A / 家人的号」） */
    async renameMusicAccount(platform, itemId) {
        // 限定在该平台卡片内查找：不同平台理论上可能撞 id，别改错号
        const row = document.querySelector(
            `.music-acc-item[data-platform="${platform}"] .music-acc-acct[data-item-id="${itemId}"]`
        );
        const shown = row ? row.querySelector('.music-acc-acct-name') : null;
        const cur = shown ? shown.textContent.trim() : '';
        // 界面上的「主账号 / 账号 2」是兜底显示值，不是用户填的备注，回填时不该当成已有备注
        const isFallback = !cur || cur === '主账号' || /^账号 \d+$/.test(cur);
        const next = window.prompt('给这个账号起个备注名（留空 = 按序号显示）', isFallback ? '' : cur);
        if (next === null) return;
        try {
            await this.request('/api/music/accounts/label', {
                method: 'POST',
                body: JSON.stringify({ platform, itemId, label: next.trim() })
            });
            showSuccess(next.trim() ? `备注已改为「${next.trim()}」` : '已清空备注');
            await this.refreshMusicAccounts();
        } catch (e) {
            showError(`改备注失败：${e.message}`);
        }
    }

    /** 开关「主号失效自动切换」（每平台独立，默认关闭） */
    async toggleMusicAccountAutoSwitch(platform, el) {
        const on = !!(el && el.checked);
        try {
            await this.request('/api/music/accounts/config', {
                method: 'POST',
                body: JSON.stringify({ autoSwitch: { [platform]: on } })
            });
            showSuccess(on
                ? '已开启：主号确认失效且备号验证通过时自动切换'
                : '已关闭自动切换');
        } catch (e) {
            if (el) el.checked = !on;
            showError(`保存失败：${e.message}`);
        }
    }

    /** 补领阈值的人话：0 表示不限（不看剩余，每轮都补） */
    _kgliteRemainText(h) {
        const n = typeof h === 'number' ? h : 0;
        return n <= 0 ? '每轮都补' : `剩余 <${n}h 才补`;
    }

    /**
     * 「自动领会员」标题行摘要：只在**收起**时展示（展开时表单里四项都在，再说一遍纯属重复）。
     * 必须和 fillSettings / 表单实时联动共用同一份逻辑，否则用户改了开始时间，摘要还是旧值。
     *
     * 措辞要点：`账号间隔` 说的是**同一轮里不同账号之间的错峰**（秒级），
     * 绝不能简写成「间隔」——那会被读成「轮与轮的间隔」，看起来像每天只跑几分钟就完事。
     * 轮间隔单独用「轮间约 X 小时不等额」表达。
     */
    _kgliteAutoSummaryText(cfg) {
        const c = cfg || {};
        if (c.autoClaim === false) return '已关闭';
        const hour = typeof c.startHour === 'number' ? c.startHour : 6;
        const rounds = typeof c.rounds === 'number' && c.rounds >= 1 ? Math.floor(c.rounds) : 3;
        let text = `${String(hour).padStart(2, '0')}:00 起 · ${rounds} 轮/天`;
        if (rounds > 1) {
            const avg = 24 / rounds;
            text += avg >= 1
                ? ` · 轮间约 ${Math.round(avg)} 小时不等额`
                : ` · 轮间约 ${Math.round(avg * 60)} 分钟不等额`;
        }
        text += ` · 账号间隔 ${this._gapText(c.gapMinSeconds, c.gapMaxSeconds)}`
            + ` · ${this._kgliteRemainText(c.minRemainHours)}`;
        // 登录态续期是独立的一件事（防 token 过期），但同样属于「自动维护」，放同一行摘要里
        const tr = this._kgliteTokenRefresh || {};
        const trOn = document.getElementById('kglite-token-refresh');
        if (trOn ? trOn.checked : tr.enabled !== false) {
            const readNum = (id, fallback) => {
                const el = document.getElementById(id);
                if (!el || String(el.value).trim() === '') return fallback;
                const n = Number(el.value);
                return Number.isFinite(n) ? n : fallback;
            };
            const lo = readNum('kglite-refresh-min', typeof tr.minDays === 'number' ? tr.minDays : 6);
            const hi = readNum('kglite-refresh-max', typeof tr.maxDays === 'number' ? tr.maxDays : 8);
            text += ` · 续期 ${lo}~${Math.max(lo, hi)} 天`;
        }
        return text;
    }

    /** 距离某个时间点还有多久的人话（给「下一轮」做补充，不重复配置描述） */
    _relTimeText(ms) {
        const diff = Number(ms) - Date.now();
        if (!Number.isFinite(diff) || diff <= 0) return '';
        const minutes = Math.round(diff / 60000);
        if (minutes < 60) return `约 ${Math.max(1, minutes)} 分钟后`;
        const hours = Math.round(minutes / 60);
        if (hours < 48) return `约 ${hours} 小时后`;
        return `约 ${Math.round(hours / 24)} 天后`;
    }

    /**
     * 表单改动时实时刷新摘要（不必等保存），收起后看到的立刻就是新值。
     * 空输入框回落到服务端当前配置，避免闪成 0。
     */
    refreshKugouLiteAutoSummary() {
        const el = document.getElementById('kglite-auto-summary');
        if (!el) return;
        const prev = this._kgliteAuto || {};
        const numOf = (id, fallback) => {
            const x = document.getElementById(id);
            if (!x || String(x.value).trim() === '') return fallback;
            const n = Number(x.value);
            return Number.isFinite(n) ? n : fallback;
        };
        const autoEl = document.getElementById('kglite-auto-claim');
            el.textContent = this._kgliteAutoSummaryText({
            autoClaim: autoEl ? autoEl.checked : prev.autoClaim,
            startHour: numOf('kglite-start-hour', prev.startHour),
            rounds: numOf('kglite-rounds', prev.rounds),
            gapMinSeconds: numOf('kglite-gap-min', prev.gapMinSeconds),
            gapMaxSeconds: numOf('kglite-gap-max', prev.gapMaxSeconds),
            minRemainHours: numOf('kglite-min-remain', prev.minRemainHours),
        });
        this._syncShortFoldSummaries();
    }

    /**
     * 每日领取账本：鼠标停在某个账号那一行时，浮出这个号「昨天新增了多久会员」。
     *
     * 领取是凌晨 6 点起定时跑的，那时候界面根本没开，用户只能在第二天从日志里翻
     * 「获得 N 小时」。服务端把结果按天落盘（kglite-claim-ledger.json），这里按账号 id
     * 一一对上，写进行上的 data-gain-tip，由 CSS 的 :hover::after 负责画气泡
     * （不占常驻高度，也不用管 5 个号把卡片撑长）。
     * 昨天没有这个号的记录、但今天有 → 退一步显示「今日」，免得当天刚领完什么都看不到。
     */
    renderKugouLiteClaimGains(report, accounts) {
        const byId = (day) => {
            const m = {};
            ((day && day.accounts) || []).forEach(a => {
                if (a && a.id) m[a.id] = a;
            });
            return m;
        };
        const y = report && report.yesterday;
        const t = report && report.today;
        const yMap = byId(y);
        const tMap = byId(t);
        // 24 的整数倍写「天」，其余写小时；只保留一位小数，别出现 7.999999
        const hoursText = (n) => {
            const h = Math.round((Number(n) || 0) * 10) / 10;
            if (h >= 24 && h % 24 === 0) return `${h / 24} 天`;
            return `${h} 小时`;
        };
        const uptimeText = (n) => {
            const h = Math.round((Number(n) || 0) * 10) / 10;
            if (h >= 24) return `${Math.round((h / 24) * 10) / 10} 天`;
            return `${h} 小时`;
        };
        // 账号当前剩余时长（来自 loadKugouLiteVip 的 accounts），用来解释「为什么今天没补」
        const remainMap = {};
        (accounts || []).forEach(a => {
            if (a && a.id && typeof a.remainHours === 'number' && a.ok !== false) remainMap[a.id] = a.remainHours;
        });
        const minRemain = (() => {
            const n = Number(this._kgliteAuto && this._kgliteAuto.minRemainHours);
            return Number.isFinite(n) && this._kgliteAuto ? n : 0;
        })();

        // 只写酷狗概念版自己的账号行：选择器必须带平台限定，否则会把 Bilibili / 汽水
        // 等其它平台的账号行也写上 data-gain-tip，悬停冒出「今日未补领 · 每轮都补」。
        document.querySelectorAll('.music-acc-item[data-platform="kglite"] .music-acc-acct').forEach(row => {
            if (!row.dataset) return;
            const id = row.dataset.itemId;
            const yHit = id ? yMap[id] : null;
            const tHit = id ? tMap[id] : null;
            const remain = id ? remainMap[id] : undefined;
            const lines = [];
            // 昨日、今日分两行写清楚：昨天有账本就明写小时数（含 0），
            // 今天无论有没有落账都要说「今日已新增 / 今日未补领」，别只报昨天。
            if (yHit) {
                lines.push(`昨日新增 ${hoursText(yHit.gainedHours)}`
                    + (yHit.adExhausted ? '（昨日额度已用光）' : '')
                    + (yHit.rounds > 1 ? ` · ${yHit.rounds} 轮` : ''));
            }
            const nextRun = this._kgliteAuto && this._kgliteAuto.nextRunAt;
            const nextText = nextRun
                ? ` · 下一轮 ${new Date(nextRun).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}`
                : '';
            if (tHit && tHit.gainedHours > 0) {
                lines.push(`今日已新增 ${hoursText(tHit.gainedHours)}`
                    + (tHit.rounds > 1 ? ` · ${tHit.rounds} 轮` : '')
                    + (tHit.adExhausted ? '（今日额度已用光）' : ''));
            } else {
                lines.push(`今日未补领${tHit && tHit.adExhausted ? '（今日额度已用光）' : ''}${nextText}`);
            }
            // 原因解释：为什么今天没补/还能不能补
            const why = [];
            if (typeof remain === 'number') why.push(`剩余 ${uptimeText(remain)}`);
            if (minRemain > 0) {
                why.push(`阈值 ${minRemain} 小时`);
                if (typeof remain === 'number' && remain >= minRemain) why.push('未到补领条件');
            } else {
                why.push('每轮都补');
            }
            if (tHit && tHit.rounds > 0) why.push(`已跑 ${tHit.rounds} 轮`);
            if (why.length) lines.push(why.join(' · '));
            if (lines.length) row.dataset.gainTip = lines.join('\n');
            else delete row.dataset.gainTip;
        });

        const yList = (y && y.accounts || []).filter(a => a && a.gainedHours > 0);
        if (yList.length) this._kgliteReportToast(y, yList, hoursText);
    }

    /** 同一天只弹一次：面板每次刷新都会重跑渲染，不拦住会一直弹 */
    _kgliteReportToast(day, list, hoursText) {
        try {
            const key = `kglite-report-${day.date}`;
            if (localStorage.getItem(key)) return;
            localStorage.setItem(key, '1');
            // 逐号列出，不给总数：用户看的是「哪个号涨了多少」，不是合计
            const parts = list.slice(0, 3).map(a => `${a.label || '账号'} +${hoursText(a.gainedHours)}`);
            const more = list.length > 3 ? ` 等 ${list.length} 个号` : '';
            showSuccess(`酷狗概念版 · 昨天新增：${parts.join('、')}${more}`);
        } catch (e) { /* localStorage 不可用时静默：只是少一次弹出提示 */ }
    }

    toggleAccountTaskDetail(platform, itemId) {
        const el = document.getElementById(`music-acc-task-detail-${platform}-${itemId}`);
        if (el) el.classList.toggle('is-open');
    }

    _taskChipHtml(text, status) {
        const st = ['ok', 'done', 'warn', 'fail', 'skip', 'info'].includes(status) ? status : 'info';
        return `<span class="music-acc-task-chip ${st}">${this.escapeHtml(text)}</span>`;
    }

    /**
     * 网易云账号任务提示：听歌进度 + 每日福利分开两组行内常驻展示，点击展开逐条结果。
     * 优先读后端写入的 details 结构化状态（不再用正则猜成败）；
     * 旧账本没有 details 时按后端同口径的保守规则归类，且「签到日历」只作 info 不进分母。
     */
    renderNeteaseAccountGains(data) {
        const listening = (data && data.neteaseListeningReport) || {};
        const benefits = (data && data.neteaseBenefitsReport) || {};
        const byId = (day) => {
            const m = {};
            ((day && day.accounts) || []).forEach(a => { if (a && a.id) m[a.id] = a; });
            return m;
        };
        const lToday = byId(listening.today), lYesterday = byId(listening.yesterday);
        const bToday = byId(benefits.today), bYesterday = byId(benefits.yesterday);
        const target = Number(listening.dailyTarget) || 20;
        const benEnabledEl = document.getElementById('wy-benefits-enabled');
        const benEnabled = benEnabledEl ? benEnabledEl.checked : (this._wyBenefits?.enabled !== false);
        const overrides = (this._wyListening && this._wyListening.accountOverrides) || {};
        const manual = (data && data.neteaseBenefitsState) || this._wyBenefitsManual || {};
        const lstManual = (data && data.neteaseListeningState) || this._wyListeningManual || {};
        this._wyListeningManual = lstManual;
        // 后台异步听歌进行中：每 15 秒自动拉一次状态刷新卡片（跑完自动停轮询）
        if (lstManual.running && !this._wyListeningPollTimer) {
            this._wyListeningPollTimer = setTimeout(async () => {
                this._wyListeningPollTimer = null;
                try {
                    const r = await this.request('/api/music/accounts/netease/listening/state');
                    const st = (r && r.data) || {};
                    this._wyListeningManual = st;
                    const stEl = document.getElementById('wy-listening-state');
                    if (stEl && st.running) stEl.textContent = st.current || '后台正在播放…';
                    if (this._lastAccountData) {
                        const mergedReport = st.report || this._lastAccountData.neteaseListeningReport;
                        this.renderNeteaseAccountGains({ ...this._lastAccountData, neteaseListeningReport: mergedReport, neteaseListeningState: st });
                    }
                } catch (_) {}
                if (this._wyListeningManual && this._wyListeningManual.running) {
                    this._wyListeningPollTimer = setTimeout(() => { this._wyListeningPollTimer = null; this.renderNeteaseAccountGains(this._lastAccountData || {}); }, 15000);
                } else {
                    this.refreshAccounts && this.refreshAccounts().catch(() => {});
                }
            }, 15000);
        }

        document.querySelectorAll('.music-acc-item[data-platform="wy"] .music-acc-acct').forEach(row => {
            if (!row.dataset || !row.dataset.itemId) return;
            const id = row.dataset.itemId;
            const lineEl = document.getElementById(`music-acc-task-line-wy-${id}`);
            const detEl = document.getElementById(`music-acc-task-detail-wy-${id}`);
            if (!lineEl || !detEl) return;
            lineEl.style.display = '';

            const ov = overrides[id] || {};
            const lstEnabled = ov.listeningEnabled !== false;
            const benAccountOn = ov.benefitsEnabled !== false;
            const parts = [];
            const detailHtml = [];

            // 1) 听歌进度（单独一组，不与福利混在一起）
            const lHit = lToday[id] || lYesterday[id];
            parts.push('<span class="music-acc-task-label">听歌</span>');
            if (manual.running) {
                // 听歌任务与福利任务相互独立，手动福利期间不影响听歌文案
            }
            const accTarget = Number((lToday[id] || lYesterday[id] || {}).target || ov.dailyTarget || target) || target;
            if (!lstEnabled) {
                parts.push(this._taskChipHtml('本号不参与', 'skip'));
            } else if (lstManual.running) {
                const p = (lToday[id] && Number(lToday[id].played)) || 0;
                parts.push(this._taskChipHtml(`今日 ${p}/${accTarget} 首（${p > 0 ? '后台播放中' : '后台排队/续跑中'}）`, 'warn'));
            } else if (lHit) {
                const p = Number(lHit.played) || 0;
                const st = p >= accTarget && accTarget > 0 ? 'ok' : (p > 0 ? 'warn' : 'info');
                parts.push(this._taskChipHtml(`今日 ${p}/${accTarget} 首`, st));
            } else {
                parts.push(this._taskChipHtml(this._wyListening?.enabled === true ? '今日未跑' : '自动听歌未开启', 'skip'));
            }

            // 2) 每日福利（使用 details 或保守归类）
            parts.push('<span class="music-acc-task-label">福利</span>');
            if (!benEnabled) {
                parts.push(this._taskChipHtml('总开关已关闭', 'skip'));
            } else if (!benAccountOn) {
                parts.push(this._taskChipHtml('本号不参与', 'skip'));
            } else if (manual.running) {
                parts.push(this._taskChipHtml(`执行中：${manual.current || '后台运行'}`, 'warn'));
            } else {
                const bHit = bToday[id];
                const isToday = !!bHit;
                const bUse = bHit || bYesterday[id];
                const prefix = isToday ? '' : '上次 ';
                if (bUse && bUse.skipped) {
                    parts.push(this._taskChipHtml(`${prefix}跳过`, 'skip'));
                    detailHtml.push(`<div class="music-acc-task-note">${this.escapeHtml(bUse.reason || '本轮跳过')}</div>`);
                } else if (bUse) {
                    const results = bUse.results || {};
                    const details = bUse.details || {};
                    const entries = Object.keys(results).map(k => {
                        const d = details[k] || { status: 'info', summary: String(results[k]) };
                        return [k, d];
                    });
                    const counted = entries.filter(([, d]) => d.status !== 'info' && d.status !== 'skip');
                    const fails = counted.filter(([, d]) => d.status === 'fail');
                    const warns = counted.filter(([, d]) => d.status === 'warn');
                    if (!entries.length) {
                        parts.push(this._taskChipHtml(`${prefix}已执行`, 'done'));
                    } else if (fails.length) {
                        parts.push(this._taskChipHtml(`${prefix}${counted.length - fails.length - warns.length}/${counted.length} 项成功`, 'fail'));
                        fails.slice(0, 2).forEach(([k]) => parts.push(this._taskChipHtml(`${k}失败`, 'fail')));
                    } else if (warns.length) {
                        warns.forEach(([k, d]) => parts.push(this._taskChipHtml(`${k} ${d.status === 'warn' && /成长/.test(k) ? '部分完成' : d.summary.slice(0, 12)}`, 'warn')));
                        if (!warns.length) parts.push(this._taskChipHtml(`${prefix}已完成`, 'ok'));
                    } else {
                        parts.push(this._taskChipHtml(`${prefix}福利已完成`, 'ok'));
                    }
                    const cal = entries.find(([k]) => k === '签到日历');
                    entries.forEach(([k, d]) => {
                        detailHtml.push(`<div class="music-acc-task-detail-row"><span class="k">${this.escapeHtml(k)}</span><span class="v ${d.status}">${this.escapeHtml(d.summary)}</span></div>`);
                    });
                    const notes = [];
                    if (!isToday) notes.push(`显示的是最近一次执行（${bYesterday.date}）的结果，今日尚未执行。`);
                    else if (bUse.ranAt) notes.push(`最近执行：${new Date(bUse.ranAt).toLocaleString('zh-CN', { hour12: false })}`);
                    if (cal) notes.push(`${cal[1].summary}（只读参考，不计入任务完成数）`);
                    notes.push('未完成项里标「需 App 内操作」的，是接口做不了的任务（如邀请好友），其余已完成的不受影响。');
                    if (notes.length) detailHtml.push(`<div class="music-acc-task-note">${this.escapeHtml(notes.join(' '))}</div>`);
                } else {
                    parts.push(this._taskChipHtml('今日未执行', 'skip'));
                    detailHtml.push('<div class="music-acc-task-note">还没有福利执行记录；每天定时自动执行，也可点下方「立即跑一次福利」。</div>');
                }
            }

            const lSummary = lstManual.running && !lToday[id]
                ? '后台任务正在运行：各账号按顺序串行播放，轮到本号或播放满一首计入后会自动更新此处的首数。'
                : (lHit
                    ? `${lToday[id] ? '今日' : '昨日'}已计入 ${Number(lHit.played) || 0} 首（目标 ${accTarget} 首）`
                    : (this._wyListening?.enabled === true ? '今天还没有听歌记录（可能尚未到开始时间，或账号未满级跳过逻辑判定中）' : '自动听歌未开启；开启后每天按设定首数模拟真实播放并上报'));
            const lHtml = `<div class="music-acc-task-detail-row"><span class="k">自动听歌</span><span class="v">${this.escapeHtml(lSummary)}</span></div>`;
            lineEl.innerHTML = parts.join('') + `<span class="music-acc-task-more">明细 ›</span>`;
            detEl.innerHTML = lHtml + detailHtml.join('');
            if (lineEl.nextElementSibling === detEl) {
                // 保持行内细节框始终在账号行内
            }
        });
        // 网易云悬停气泡：行内常驻任务行之外，悬停给出听歌进度 + 福利待办/待领摘要
        document.querySelectorAll('.music-acc-item[data-platform="wy"] .music-acc-acct').forEach(row => {
            if (!row.dataset || !row.dataset.itemId) return;
            const id = row.dataset.itemId;
            const l = lToday[id] || lYesterday[id];
            const b = bToday[id] || bYesterday[id];
            const lines = [];
            if (l) lines.push(`听歌 ${Number(l.played) || 0}/${Number(l.target || accTarget) || accTarget} 首`);
            else lines.push(this._wyListening?.enabled === true ? '听歌 今日未跑' : '自动听歌未开启');
            if (b) {
                const pending = Object.entries(b.details || {})
                    .filter(([, v]) => v && (v.status === 'warn' || v.status === 'fail'))
                    .map(([k, v]) => `${k}：${v.summary}`);
                lines.push(pending.length ? pending.join('\n') : '每日福利 今日已完成');
            } else if (benEnabled) lines.push('每日福利 今日未执行');
            if (lines.length) row.dataset.wyTip = lines.join('\n');
            else delete row.dataset.wyTip;
        });
        this._syncBackupFoldSummaries();
    }

    /** 概念版账号行内「今日领会员」常驻结论 + 最近一次领取明细卡（点击展开，不靠 hover） */
    renderKugouLiteTaskLines(d) {
        this._kgliteLastVip = d;
        const report = (d && d.claimReport) || {};
        const byId = (day) => {
            const m = {};
            ((day && day.accounts) || []).forEach(a => { if (a && a.id) m[a.id] = a; });
            return m;
        };
        const tMap = byId(report.today), yMap = byId(report.yesterday);
        const minRemain = Number(d?.minRemainHours) || 0;
        const nextRunAt = d?.nextRunAt;
        const fmtShort = (ms) => new Date(ms).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
        const nextText = nextRunAt ? `下一轮 ${fmtShort(nextRunAt)}` : '';
        const hoursText = (n) => {
            const h = Math.round((Number(n) || 0) * 10) / 10;
            return h >= 24 && h % 24 === 0 ? `${h / 24} 天` : `${h} 小时`;
        };
        const claimAll = d?.claimAll || {};
        const lastRound = d?.lastRound || null;

        (d?.accounts || []).forEach(acct => {
            const lineEl = document.getElementById(`music-acc-task-line-kglite-${acct.id}`);
            const detEl = document.getElementById(`music-acc-task-detail-kglite-${acct.id}`);
            if (!lineEl || !detEl) return;
            lineEl.style.display = '';
            const id = acct.id;
            const tHit = tMap[id], yHit = yMap[id];
            const parts = [`<span class="music-acc-task-label">领会员</span>`];
            const rows = [];
            const notes = [];

            // 领取进行中（手动全部领取或轮询状态 running）优先显示进度提示
            if (claimAll.running) {
                parts.push(this._taskChipHtml('本轮后台领取进行中', 'warn'));
                notes.push('正在按账号错峰逐个领取（账号间隔几十分钟属正常设置），完成会自动更新这里。');
            } else if (!acct.ok) {
                parts.push(this._taskChipHtml('领取不可用', 'fail'));
                rows.push(['会员状态读取', acct.error || '账号状态查询失败（可能 token 失效）', 'fail']);
                notes.push('请通过「⋯ → 验证这个号 / 扫码登录」确认登录态；token 过期时需重新登录后才能领 VIP。');
            } else if (tHit && (tHit.adExhausted || tHit.gainedHours >= 24)) {
                parts.push(this._taskChipHtml(`今日已领满 +${hoursText(tHit.gainedHours)}`, 'ok'));
                rows.push(['今日累计领取', `+${hoursText(tHit.gainedHours)}（今日额度已用光）`, 'ok']);
                rows.push(['当前剩余 VIP', `${Math.round((acct.remainHours || 0) * 10) / 10} 小时`, 'ok']);
            } else if (tHit && tHit.gainedHours > 0) {
                const quotaText = typeof tHit.adDone === 'number' ? `今日广告已领 ${tHit.adDone}/8 次` : '今日已领过';
                parts.push(this._taskChipHtml(`今日 +${hoursText(tHit.gainedHours)}`, 'ok'));
                rows.push(['今日累计领取', `+${hoursText(tHit.gainedHours)}（${quotaText}）`, 'ok']);
                if (minRemain > 0 && typeof acct.remainHours === 'number') {
                    const below = acct.remainHours < minRemain;
                    parts.push(this._taskChipHtml(below ? `剩 ${Math.round(acct.remainHours)}h，下轮再补` : `剩 ${Math.round(acct.remainHours)}h，暂不补`, below ? 'warn' : 'skip'));
                    notes.push(below
                        ? `当前剩余低于阈值 ${minRemain}h，下一轮自动补领。`
                        : `当前剩余 ≥ 补领阈值 ${minRemain}h，下一轮会自动跳过（避免把会员堆到明年）。`);
                }
            } else {
                // 今日账本未记录新增小时：区分「今日额度已领满（gained=0）」「剩余够而跳过」「还没跑过」
                if (tHit && tHit.adExhausted) {
                    parts.push(this._taskChipHtml('今日额度已领满（+0h）', 'done'));
                    rows.push(['今日额度', '平台返回今日已领满，后续轮次不再重复请求', 'done']);
                } else if (!d.autoClaim) {
                    parts.push(this._taskChipHtml('自动领取已关闭', 'skip'));
                    notes.push('不会自动补领；可手动点「立即全部领取」或 ⋯ → 领取 VIP。');
                } else if (typeof acct.remainHours === 'number' && minRemain > 0 && acct.remainHours >= minRemain) {
                    parts.push(this._taskChipHtml('今日未补领（剩余充足）', 'skip'));
                    rows.push(['未补领原因', `剩余 ${Math.round(acct.remainHours * 10) / 10}h ≥ 阈值 ${minRemain}h`, '']);
                } else {
                    parts.push(this._taskChipHtml('今日尚未领到', 'info'));
                    rows.push(['今日状态', yHit ? `昨日共新增 ${hoursText(yHit.gainedHours)}；今日暂未新增` : '今日暂未新增记录', '']);
                }
                if (minRemain > 0) rows.push(['补领规则', `剩余 < ${minRemain} 小时才自动补（每轮只给不够的号补）`, '']);
                else rows.push(['补领规则', '不限阈值：每轮都给所有号补到当日额度上限', '']);
            }

            // 最近一次单号或整轮里关于这个号的明确原因
            const myLast = lastRound?.items?.find(x => x.id === id);
            if (myLast) {
                if (myLast.error) rows.push(['最近一次领取', `未成功：${myLast.error}`, 'fail']);
                else if (myLast.skipped) rows.push(['最近一次补领', myLast.reason || '本轮跳过', 'skip']);
                if (Array.isArray(myLast.steps) && myLast.steps.length) {
                    myLast.steps.forEach(s => rows.push([s.name, s.message, s.ok ? 'ok' : 'fail']));
                }
            }

            if (d.autoClaim !== false && nextText) notes.push(nextText);
            lineEl.innerHTML = parts.join('') + '<span class="music-acc-task-more">明细 ›</span>';
            detEl.innerHTML = rows.map(([k, v, st]) =>
                `<div class="music-acc-task-detail-row"><span class="k">${this.escapeHtml(k)}</span><span class="v ${st}">${this.escapeHtml(v)}</span></div>`).join('')
                + (notes.length ? `<div class="music-acc-task-note">${this.escapeHtml(notes.join(' '))}</div>` : '');
        });
        this._syncBackupFoldSummaries();

        // 卡片设置区下方：最近一次领取结果常驻卡（可展开逐号明细）
        const box = document.getElementById('kglite-last-round');
        if (box) {
            if (!lastRound) {
                box.style.display = 'none';
            } else {
                box.style.display = '';
                const expanded = box.classList.contains('is-expanded');
                const timeText = new Date(lastRound.at).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
                const modeLabel = lastRound.mode === 'auto' ? '自动补领' : (lastRound.mode === 'single' ? '单号手动领取' : '手动全部领取');
                if (lastRound.halted) {
                    box.innerHTML = `<div><b>最近一次领取</b>（${timeText} · ${modeLabel}）：未执行，${this.escapeHtml(lastRound.halted)}</div>`;
                } else {
                    const brief = lastRound.items.map(it => {
                        if (it.skipped) return `${it.label}：跳过`;
                        if (it.error) return `${it.label}：未成功`;
                        return `${it.label}：+${hoursText(it.gainedHours || 0)}`;
                    }).join('；');
                    const detailRows = lastRound.items.map(it => {
                        let val = '', st = '';
                        if (it.skipped) { val = it.reason || '本轮跳过'; st = 'info'; }
                        else if (it.error) { val = it.error; st = 'fail'; }
                        else {
                            val = `+${hoursText(it.gainedHours || 0)}${typeof it.remainHours === 'number' ? ` · 现剩余 ${it.remainHours}h` : ''}`;
                            st = (it.gainedHours || 0) > 0 ? 'ok' : 'info';
                            if (!it.gainedHours) val = `本轮未新增${it.reason ? `（${it.reason}）` : ''}`;
                        }
                        return `<div class="music-acc-task-detail-row"><span class="k">${this.escapeHtml(it.label)}</span><span class="v ${st}">${this.escapeHtml(val)}</span></div>`;
                    }).join('');
                    box.innerHTML = `<div><b>最近一次领取</b>（${timeText} · ${modeLabel}）：${this.escapeHtml(brief)} <span class="music-acc-task-more">${expanded ? '收起 ▴' : '逐号明细 ▾'}</span></div>`
                        + (expanded ? `<div style="margin-top:6px;">${detailRows}</div>` : '');
                }
            }
        }
    }

    /** 酷我免费畅听：读三本账现状 + 配置 + 今日账本，回填到卡片 */
    async loadKuwoFreeMode() {
        if (!document.getElementById('kw-free-enabled')) return;
        try {
            const res = await this.request('/api/music/accounts/kw/free-mode');
            const d = (res && res.data) || {};
            this._kwFreeMode = d.config || {};
            const cfg = this._kwFreeMode;
            const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = String(v); };
            const enEl = document.getElementById('kw-free-enabled');
            if (enEl) enEl.checked = cfg.enabled === true;
            const laneCfg = cfg.lanes || {};
            const setChk = (id, v) => { const el = document.getElementById(id); if (el) el.checked = !!v; };
            setChk('kw-free-lane-freemium', laneCfg.freemium !== false);
            setChk('kw-free-lane-cyp', laneCfg.cyp === true);
            setChk('kw-free-lane-music', laneCfg.music === true);
            setVal('kw-free-mode', cfg.mode || 'ondemand');
            setVal('kw-free-claims-per-run', typeof cfg.claimsPerRun === 'number' ? cfg.claimsPerRun : 1);
            setVal('kw-free-daily-max', typeof cfg.dailyMax === 'number' ? cfg.dailyMax : 0);
            setVal('kw-free-min-gap', typeof cfg.minGapSeconds === 'number' ? cfg.minGapSeconds : 60);
            setVal('kw-free-start-hour', typeof cfg.startHour === 'number' ? cfg.startHour : 0);
            setVal('kw-free-start-jitter', typeof cfg.startJitterMaxSeconds === 'number' ? cfg.startJitterMaxSeconds : 0);
            setVal('kw-free-target-hours', typeof cfg.targetHours === 'number' ? cfg.targetHours : 0);
            setVal('kw-free-gap-min', typeof cfg.accountGapMinSeconds === 'number' ? cfg.accountGapMinSeconds : 60);
            setVal('kw-free-gap-max', typeof cfg.accountGapMaxSeconds === 'number' ? cfg.accountGapMaxSeconds : 600);
            const lanes = d.lanes || {};
            const fmtEnd = (ms) => ms ? new Date(ms).toLocaleString('zh-CN', {
                hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'
            }) : '无时长';
            const today = d.today || {};
            const byLane = today.byLane || {};
            const stateEl = document.getElementById('kw-free-state');
            if (stateEl) {
                const next = d.nextRunAt ? ` · 下次 ${fmtEnd(d.nextRunAt)}` : '';
                const lines = ['freemium', 'cyp', 'music'].map(k => {
                    const v = lanes[k] || {};
                    const left = v.ok ? (v.endTime ? `至 ${fmtEnd(v.endTime)}` : '空') : '读取失败';
                    const quota = v.dayRemain !== undefined ? ` 余${v.dayRemain}/${v.dayLimit}` : '';
                    return `${k}: ${left}${quota}（今日按需领 ${byLane[k] || 0} 次）`;
                });
                const rec = d.recommendation || {};
                lines.push(`今日已领 ${today.count || 0} 次${next} ｜ 推荐下次领取：${rec.lane || 'freemium'}${rec.reason ? `（${rec.reason}）` : ''}`);
                stateEl.textContent = lines.join('\n');
                stateEl.style.whiteSpace = 'pre-line';
            }
            const sumEl = document.getElementById('kw-free-summary');
            if (sumEl) sumEl.textContent = `${cfg.enabled === true ? '开' : '关'} · ${cfg.mode || 'ondemand'} · 每次${cfg.claimsPerRun || 1}次`;
            this._kwFreeModeReport = Object.assign({}, this._kwFreeModeReport || {}, {
                byUid: d.byUid || {},
                itemUidMap: d.itemUidMap || (this._kwFreeModeReport && this._kwFreeModeReport.itemUidMap) || {},
                lanesByUid: Object.fromEntries(Object.entries(d.byUid || {}).map(([uid, st]) => [uid, st.lanes || {}])),
                nextRunAt: d.nextRunAt || 0,
            });
            this._syncShortFoldSummaries();
            this.renderKwAccountTips();
        } catch (e) { /* 不影响其它卡片 */ }
    }

    /** 保存酷我免费畅听设置 */
    async saveKuwoFreeMode() {
        const numOf = (id, def) => {
            const el = document.getElementById(id);
            if (!el || String(el.value).trim() === '') return def;
            const n = Number(el.value);
            return Number.isFinite(n) ? n : def;
        };
        const body = {
            kwFreeModeEnabled: !!(document.getElementById('kw-free-enabled') || {}).checked,
            kwFreeModeLanes: {
                freemium: !!(document.getElementById('kw-free-lane-freemium') || {}).checked,
                cyp: !!(document.getElementById('kw-free-lane-cyp') || {}).checked,
                music: !!(document.getElementById('kw-free-lane-music') || {}).checked,
            },
            kwFreeModeMode: (document.getElementById('kw-free-mode') || {}).value,
            kwFreeModeClaimsPerRun: numOf('kw-free-claims-per-run', 1),
            kwFreeModeDailyMax: numOf('kw-free-daily-max', 0),
            kwFreeModeMinGapSeconds: numOf('kw-free-min-gap', 60),
            kwFreeModeStartHour: numOf('kw-free-start-hour', 0),
            kwFreeModeStartJitterMaxSeconds: numOf('kw-free-start-jitter', 0),
            kwFreeModeTargetHours: numOf('kw-free-target-hours', 0),
            kwFreeModeMinRemainHours: numOf('kw-free-min-remain', 20),
            kwFreeModeAccountGapMinSeconds: numOf('kw-free-gap-min', 60),
            kwFreeModeAccountGapMaxSeconds: numOf('kw-free-gap-max', 600),
        };
        try {
            await this.request('/api/music/accounts/config', { method: 'POST', body: JSON.stringify(body) });
            await this.loadKuwoFreeMode();
            showSuccess('已保存，酷我免费畅听按新设置执行');
        } catch (e) {
            showError(`保存失败：${e.message}`);
        }
    }

    /** 手动批量领取：勾选账本 × 每次领取次数（仍过每日上限/最短间隔闸） */
    async claimKuwoFreeModeNow(btn) {
        if (btn) btn.disabled = true;
        if (btn) btn.textContent = '领取中…';
        try {
            const res = await this.request('/api/music/accounts/kw/free-mode/claim', {
                method: 'POST', body: JSON.stringify({})
            });
            const results = (res && res.data) || [];
            const parts = [];
            let anyOk = false;
            for (const r of results) {
                const oks = (r.outcomes || []).filter(o => o.ok);
                if (oks.length) {
                    anyOk = true;
                    parts.push(`${r.lane} +${oks.length * 30} 分钟（${oks.length} 次）`);
                    continue;
                }
                const first = (r.outcomes || [])[0] || {};
                if (first.skipped === 'has_time') parts.push(`${r.lane} 还有时长，跳过`);
                else if (first.skipped === 'daily_max') parts.push(`${r.lane} 今日已到上限`);
                else if (first.skipped === 'min_gap') parts.push(`${r.lane} 间隔太短`);
                else parts.push(`${r.lane} ${first.error || first.reason || '未领取'}`);
            }
            if (anyOk) showSuccess(`已领取：${parts.join('；')}`);
            else showSuccess(`未领取：${parts.join('；') || '没有勾选任何账本'}`);
            await this.loadKuwoFreeMode();
        } catch (e) {
            showError(`领取失败：${e.message}`);
        } finally {
            if (btn) btn.disabled = false;
            if (btn) btn.textContent = '立即领取';
        }
    }

    /** 酷狗标准版账号行悬停气泡：今日签到/剩余资格/账本（对照概念版 data-gain-tip） */
    renderKgStdAccountTips() {
        if (!this._kgCheckInState) return;
        const q = (this._kgCheckInState.probe && this._kgCheckInState.probe.qualification) || {};
        const id = (this._kgCheckInState.probe && this._kgCheckInState.probe.identity) || {};
        const today = this._kgCheckInState.today || {};
        const cfg = this._kgCheckInState.config || {};
        const entries = today.entries || [];
        const lines = [
            `免费听资格 今日${q.usedTimes ?? 0}/${q.number ?? '-'}次 · 单次${q.seconds ? Math.round(q.seconds / 60) + '分' : '-'} · 剩余${Math.round((q.authLeftSeconds ?? 0) / 60)}分`,
            `免费时长到期 ${id.expiredAt ? new Date(id.expiredAt * 1000).toLocaleString('zh-CN', { hour12: false }) : '无'}`,
            `签到账本 今日${today.okCount || 0}次成功 / ${today.count || 0}条记录 · 自动${cfg.enabled === true ? '开' : '关'}`,
        ];
        if (entries.length) {
            const e = entries[0];
            const reason = String(e.reason || '');
            // 30021 = 平台当日定时签到拒绝（前一天成功不代表次日必成，平台侧限制）；原文外文时给中文解读
            const reasonShow = e.errorCode === 30021 ? `${reason}（平台拒绝本次签到，30021）` : reason;
            lines.push(`最近一次 ${e.ok ? (e.alreadyCheckedIn ? '今日已签到' : `到账 ${Math.round((e.duration || 0) / 60)}分`) : '未领'} · ${reasonShow || '-'}`);
        }
        // 会员时长 + 红卡领取状态（红卡 = 每日看视频领 1 天豪华 VIP；数据来自 /kg/red-card-2238 只读状态）
        const rcAccounts = (this._kgRedCardState && this._kgRedCardState.accounts) || [];
        const rcByItem = new Map(rcAccounts.map(a => [a.itemId, a]));
        const vipEnd = (row, fallback) => {
            const t = (row && row.vip && row.vip.vip_end_time) || fallback || '';
            return t || '未知';
        };
        const itemId = row.dataset.itemId || '';
        const rc = rcByItem.get(itemId);
        if (rc) {
            const claimed = rc.claimedToday || (rc.task && rc.task.exchange_status === 1) ||
                ((rcAccounts.some(a => a.claimedToday) ) && !rcAccounts.some(a => a.task && a.task.exchange_status === 2));
            const todayOk = claimed || (rc.task && rc.task.today_exchange_count > 0);
            lines.push(`会员到期 ${vipEnd(rc)} · 红卡${todayOk ? '✅今日已领' : '⏳今日未领'}`);
        } else if (rcAccounts.length) {
            // 旧结构（无逐号行）：取今日任一账本记录兜底
            const rcToday = (this._kgRedCardState && this._kgRedCardState.today) || {};
            const okCount = (rcToday.entries || []).filter(e => e.result === 'ok' || e.result === 'already' || e.result === 'already_after_submit').length;
            lines.push(`红卡 今日账本${rcToday.count || 0}条${okCount ? `（${okCount}条成功，会员已到账）` : '（暂无成功记录）'}`);
        }
        document.querySelectorAll('.music-acc-item[data-platform="kg"] .music-acc-acct').forEach(r => {
            if (!r.dataset) return;
            r.dataset.kgTip = lines.join('\n');
        });
    }

    /** 咪咕账号行悬停气泡（2026-01-02 分组重排）：按 App 同款分类——签到/听歌/日常/国风/兑换/风控。
     *  多账号逐行取各号自己的状态（?itemId=），不再全平台共用一份文案。 */
    renderMgAccountTips() {
        const rows = document.querySelectorAll('.music-acc-item[data-platform="mg"] .music-acc-acct');
        if (!rows.length) return;
        rows.forEach(row => {
            if (!row.dataset) return;
            const itemId = row.dataset.itemId || '';
            void this._renderMgAccountTipForRow(row, itemId);
        });
    }

    async _renderMgAccountTipForRow(row, itemId) {
        try {
            const url = itemId
                ? `/api/music/accounts/mg/ai-bean?itemId=${encodeURIComponent(itemId)}`
                : '/api/music/accounts/mg/ai-bean';
            const res = await this.request(url);
            const st = (res && res.data) || {};
            row.dataset.mgTip = this._buildMgTipLines(st).join('\n');
        } catch (e) { /* 取数失败保留旧气泡，不弹错 */ }
    }

    /** 咪咕气泡分组文案（2026-01-02 精简版）：签到 / 听歌 / 日常 / 国风 / 兑换，风控仅异常才占一行。
     *  口径：听歌「得豆」与兑换阈值都看账户总余额 availableNum（query-available），
     *  不再把当日进度 aiBeanNum 当余额，也不直出账本失败原因。 */
    _buildMgTipLines(st) {
        const t = st.task || {};
        const cfg = st.config || {};
        const detail = st.detail || {};
        const lines = [];
        // 【签到】完成 n/2
        const sign = detail.sign || [];
        if (sign.length) {
            const done = sign.filter(s => s.ok || s.skipped === 'already_done').length;
            lines.push(`签到 ${done}/${sign.length} 完成`);
        }
        // 【听歌】已完成档位/总档位 + 今日已达成档位豆/当日满额
        const tasks = t.tasks || [];
        const beans = t.availableNum !== undefined && t.availableNum !== null ? t.availableNum : null;
        if (t.ok && tasks.length) {
            const done = tasks.filter(x => x.status >= 1).length;
            const gotBeans = tasks.filter(x => x.status >= 1).reduce((s, x) => s + (Number(x.num) || 0), 0);
            const allBeans = tasks.reduce((s, x) => s + (Number(x.num) || 0), 0);
            lines.push(`听歌 ${done}/${tasks.length}档 得豆${gotBeans}/${allBeans}`);
        }
        // 【日常】固定两项：浏览社区 / 评论歌曲（当日无账本记录即未完成）；打卡只在有记录时附在行尾
        const daily = detail.daily || [];
        if (t.ok || daily.length) {
            const qsq = daily.find(d => d.kind === 'qsq');
            const cmt = daily.find(d => d.kind === 'comment');
            const st1 = d => (d && d.ok === true) ? '完成' : '未完成';
            const parts = [`浏览社区${st1(qsq)}`, `评论${st1(cmt)}`];
            const marks = ['noon-check', 'night-check'].filter(k => daily.some(d => d.kind === k && d.ok === true)).length;
            if (marks) parts.push(`打卡${marks}/2`);
            lines.push(`日常 ${parts.join(' ')}`);
        }
        // 【国风】歌单听歌 / 活动视频；待领但协议领不动（200011 拒绝）时明示「需App手领」
        const gfNames = { 'gfdd-song': '歌单', 'gfdd-video': '视频' };
        const gf = detail.gf || [];
        if (gf.length) {
            lines.push('国风 ' + gf.map(g => {
                const nm = gfNames[g.taskId] || g.taskId;
                if (g.claimed) return `${nm}完成`;
                if ((g.time || 0) >= (g.needTime || 1200000)) {
                    return g.protocolRejected ? `${nm}待领·需App手领(协议拒绝${g.rejectCode || 200011})` : `${nm}待领`;
                }
                const pct = Math.min(100, Math.round(((g.time || 0) / (g.needTime || 1200000)) * 100));
                return `${nm}进行中${pct}%`;
            }).join(' '));
        }
        // 【兑换】账户 AI豆总余额 / 阈值（余额与听歌当日得豆是两个口径，兑换只看余额）
        const threshold = cfg.minBeans ?? 5;
        lines.push(`豆余额 ${beans === null ? '-' : beans}（满${threshold}豆兑换）`);
        // 【风控】正常不占行，异常才写短标签
        const risk = detail.risk || {};
        if (risk.supported) {
            const pb = risk.platformBreaker;
            const breaker = (risk.breakers || []).find(b => b.active || b.probePending);
            const bannedLine = (risk.lines || []).find(l => l.active);
            if (pb && pb.active) lines.push('风控 平台熔断');
            else if (breaker) lines.push(breaker.active ? '风控 熔断' : '风控 待探测');
            else if (bannedLine) lines.push('风控 封线');
        }
        return lines;
    }

    /** 酷狗标准版签到：读资格 + 配置 + 今日账本 */
    async loadKugouStdCheckIn() {
        if (!document.getElementById('kg-checkin-enabled')) return;
        try {
            const res = await this.request('/api/music/accounts/kg/check-in');
            const d = (res && res.data) || {};
            const cfg = d.config || {};
            const enEl = document.getElementById('kg-checkin-enabled');
            if (enEl) enEl.checked = cfg.enabled === true;
            const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = String(v); };
            setVal('kg-checkin-start-hour', typeof cfg.startHour === 'number' ? cfg.startHour : 8);
            setVal('kg-checkin-min-remain', typeof cfg.minRemainHours === 'number' ? cfg.minRemainHours : 0);
            setVal('kg-checkin-min-gap', typeof cfg.minGapSeconds === 'number' ? cfg.minGapSeconds : 300);
            this._kgCheckInState = d;
            const q = (d.probe && d.probe.qualification) || {};
            const idn = (d.probe && d.probe.identity) || {};
            const stateEl = document.getElementById('kg-checkin-state');
            if (stateEl) {
                stateEl.textContent = `今日 ${q.usedTimes ?? 0}/${q.number ?? '-'} 次 · 剩余 ${Math.round((q.authLeftSeconds ?? 0) / 60)} 分钟 · 到期 ${idn.expiredAt ? new Date(idn.expiredAt * 1000).toLocaleString('zh-CN', { hour12: false }) : '无'}；手动签到绕过总开关。`;
            }
            const sumEl = document.getElementById('kg-checkin-summary');
            if (sumEl) sumEl.textContent = cfg.enabled === true ? '开' : '关';
        } catch (e) { /* 不影响其它卡片 */ }
    }

    /** 保存酷狗标准版签到设置 */
    async saveKugouStdCheckIn() {
        const numOf = (id, def) => {
            const el = document.getElementById(id);
            if (!el || String(el.value).trim() === '') return def;
            const n = Number(el.value);
            return Number.isFinite(n) ? n : def;
        };
        const body = {
            kgCheckInEnabled: !!(document.getElementById('kg-checkin-enabled') || {}).checked,
            kgCheckInStartHour: numOf('kg-checkin-start-hour', 8),
            kgCheckInMinRemainHours: numOf('kg-checkin-min-remain', 0),
            kgCheckInMinGapSeconds: numOf('kg-checkin-min-gap', 300),
        };
        try {
            await this.request('/api/music/accounts/config', { method: 'POST', body: JSON.stringify(body) });
            await this.loadKugouStdCheckIn();
            showSuccess('已保存，酷狗标准版签到按新设置执行');
        } catch (e) { showError(`保存失败：${e.message}`); }
    }

    /** 咪咕日常任务：开关 + 四组窗口 */
    async saveMiguDailyTask() {
        const tv = id => {
            const el = document.getElementById(id);
            const v = el ? String(el.value).trim() : '';
            return /^\d{1,2}:\d{2}$/.test(v) ? v : undefined;
        };
        const body = {
            mgDailyTaskEnabled: !!(document.getElementById('mg-dt-enabled') || {}).checked,
            mgDailyTaskNoonWindowStart: tv('mg-dt-noon-s'),
            mgDailyTaskNoonWindowEnd: tv('mg-dt-noon-e'),
            mgDailyTaskNightWindowStart: tv('mg-dt-night-s'),
            mgDailyTaskNightWindowEnd: tv('mg-dt-night-e'),
            mgDailyTaskFreeWindowStart: tv('mg-dt-free-s'),
            mgDailyTaskFreeWindowEnd: tv('mg-dt-free-e'),
            mgDailyTaskCatchupWindowStart: tv('mg-dt-catchup-s'),
            mgDailyTaskCatchupWindowEnd: tv('mg-dt-catchup-e'),
        };
        try {
            await this.request('/api/music/accounts/config', { method: 'POST', body: JSON.stringify(body) });
            showSuccess('已保存，咪咕打卡窗口已重排');
        } catch (e) { showError(`保存失败：${e.message}`); }
    }

    /** 咪咕每日流水线：独立开关 + 可手动修改时间窗口（支持留空=跟随凌晨主阶段） */
    async saveMiguPipe() {
        const ck = id => !!(document.getElementById(id) || {}).checked;
        const tv = id => {
            const el = document.getElementById(id);
            if (!el) return '';
            const v = String(el.value || '').trim();
            if (v === '') return '';
            return /^\d{1,2}:\d{2}$/.test(v) ? v : '';
        };
        const body = {
            mgPipeEnabled: ck('mp-enabled'),
            mgPipeNightMainEnabled: ck('mp-night-main-enabled'),
            mgPipeNightMainWindowStart: tv('mp-night-s') || '00:20',
            mgPipeNightMainWindowEnd: tv('mp-night-e') || '01:00',
            mgPipeGfSongEnabled: ck('mp-gf-song-enabled'),
            mgPipeGfVideoEnabled: ck('mp-gf-video-enabled'),
            mgPipeGfVideoWindowStart: tv('mp-video-s'),
            mgPipeGfVideoWindowEnd: tv('mp-video-e'),
            mgPipeQsqEnabled: ck('mp-qsq-enabled'),
            mgPipeCommentEnabled: ck('mp-comment-enabled'),
            mgPipeDailyWindowStart: tv('mp-daily-s'),
            mgPipeDailyWindowEnd: tv('mp-daily-e'),
            mgPipeSignEnabled: ck('mp-sign-enabled'),
            mgPipeSignWindowStart: tv('mp-sign-s') || '07:30',
            mgPipeSignWindowEnd: tv('mp-sign-e') || '08:30',
            mgPipeMorningCatchupEnabled: ck('mp-morning-catchup-enabled'),
            mgPipeMorningCatchupFallbackTime: tv('mp-fallback-time') || '08:30',
            mgPipeSongCatchupEnabled: ck('mp-song-catchup-enabled'),
            mgPipeRedeemEnabled: ck('mp-redeem-enabled'),
            mgPipeEveningClaimEnabled: ck('mp-evening-enabled'),
            mgPipeEveningClaimWindowStart: tv('mp-evening-s') || '20:30',
            mgPipeEveningClaimWindowEnd: tv('mp-evening-e') || '21:00',
        };
        try {
            const res = await this.request('/api/music/accounts/config', { method: 'POST', body: JSON.stringify(body) });
            const mp = (res && res.data && res.data.mgPipe) || null;
            if (mp && this._mgDailyTask) this._mgDailyTask.mgPipe = mp;
            const labelMap = { nightMain: '凌晨主阶段', gfVideo: '国风视频', dailyKinds: '浏览+评论', morningSign: '早上签到联动链', morningCatchupOnly: '早上缺口补足(兜底)', eveningClaim: '晚间轻补领' };
            const tip = document.getElementById('mp-next-tip');
            if (tip && mp && Array.isArray(mp.schedule)) {
                tip.textContent = '下一次排程：' + (mp.schedule.length
                    ? mp.schedule.map(s => `${labelMap[s.key] || s.key} ${s.bjTime || '-'}`).join(' · ')
                    : '总开关关闭时不排程');
            }
            showSuccess('已保存，咪咕流水线定时器已按新窗口立即重排');
        } catch (e) { showError(`保存失败：${e.message}`); }
    }

    async runMiguPipeManual(action, btn) {
        if (btn) btn.disabled = true;
        try {
            const res = await this.request('/api/music/accounts/mg/pipe/run', { method: 'POST', body: JSON.stringify({ action }) });
            const d = (res && res.data) || {};
            if (action === 'claimAll') {
                const rs = (d.results || []).map(r => `${r.label || r.itemId}: 档位豆+${r.tierClaimed} 国风+${(r.gfClaimed || []).length}${r.skipped ? '(' + r.skipped + ')' : ''}`).join('；');
                showSuccess(rs || d.message || '全领完成');
            } else {
                showSuccess(d.message || '已受理，后台执行中');
            }
        } catch (e) { showError(`执行失败：${e.message}`); }
        finally { if (btn) btn.disabled = false; }
    }

    /** 酷狗标准版积分档位领奖：开关 + 单轮档数 */
    async saveKugouH5Claim() {
        const numOf = (id, def) => {
            const el = document.getElementById(id);
            if (!el || String(el.value).trim() === '') return def;
            const n = Number(el.value);
            return Number.isFinite(n) ? n : def;
        };
        const body = {
            kgH5ClaimEnabled: !!(document.getElementById('kg-h5c-enabled') || {}).checked,
            kgH5ClaimMaxLevelsPerRun: numOf('kg-h5c-max-levels', 6),
        };
        try {
            await this.request('/api/music/accounts/config', { method: 'POST', body: JSON.stringify(body) });
            showSuccess('已保存，酷狗标准版积分档位领奖按新设置执行');
        } catch (e) { showError(`保存失败：${e.message}`); }
    }

    /** 酷狗标准版积分档位领奖：手动领一次 */
    async claimKugouH5ClaimNow(btn) {
        if (btn) btn.disabled = true;
        try {
            const res = await this.request('/api/music/accounts/kg/h5-claim/claim', { method: 'POST', body: '{}' });
            const d = (res && res.data) || {};
            showSuccess(d.message || `本轮领奖完成（领取 ${d.claimed ?? '-'} 档）`);
        } catch (e) { showError(`领取失败：${e.message}`); }
        finally { if (btn) btn.disabled = false; }
    }

    /** 酷狗标准版福利红卡 2238：保存设置（开关/开始小时/账号间隔） */
    async saveKugouRedCard() {
        const numOf = (id, def) => {
            const el = document.getElementById(id);
            if (!el || String(el.value).trim() === '') return def;
            const n = Number(el.value);
            return Number.isFinite(n) ? n : def;
        };
        const body = {
            kgRedCardEnabled: !!(document.getElementById('kg-rc-enabled') || {}).checked,
            kgRedCardStartHour: numOf('kg-rc-start-hour', 9),
            kgRedCardAccountGapMinSeconds: numOf('kg-rc-gap-min', 60),
            kgRedCardAccountGapMaxSeconds: numOf('kg-rc-gap-max', 600),
        };
        try {
            await this.request('/api/music/accounts/config', { method: 'POST', body: JSON.stringify(body) });
            showSuccess('已保存，酷狗标准版福利红卡按新设置执行');
        } catch (e) { showError(`保存失败：${e.message}`); }
    }

    /** 酷狗标准版福利红卡 2238：手动领一次（遍历全账号，间隔内置随机） */
    async claimKugouRedCardNow(btn) {
        if (btn) btn.disabled = true;
        try {
            const res = await this.request('/api/music/accounts/kg/red-card-2238/claim', { method: 'POST', body: '{}' });
            const d = (res && res.data) || {};
            const lines = (d.results || []).map(r => `${r.itemId}: ${r.message || r.result}`);
            showSuccess([d.message || '红卡领取完成', ...lines].join('\n'));
        } catch (e) { showError(`领取失败：${e.message}`); }
        finally { if (btn) btn.disabled = false; }
    }

    /** 手动签到一次 */
    async claimKugouStdCheckInNow(btn) {
        if (btn) btn.disabled = true;
        try {
            const res = await this.request('/api/music/accounts/kg/check-in/claim', { method: 'POST', body: '{}' });
            const d = (res && res.data) || {};
            if (d.ok) showSuccess(d.alreadyCheckedIn ? '今日已签到' : `签到成功 +${Math.round((d.duration || 0) / 60)} 分钟`);
            else showError(d.message || '签到未成功');
            await this.loadKugouStdCheckIn();
            this.renderKgStdAccountTips();
        } catch (e) { showError(`签到失败：${e.message}`); }
        finally { if (btn) btn.disabled = false; }
    }

    /** 咪咕 AI豆兑换：读任务表 + 配置 + 今日账本，回填到卡片 */
    async loadMiguAiBean() {
        if (!document.getElementById('mg-bean-enabled')) return;
        try {
            const res = await this.request('/api/music/accounts/mg/ai-bean');
            const d = (res && res.data) || {};
            this._mgAiBean = d;
            this._mgAiBeanState = d;
            const cfg = d.config || {};
            const enEl = document.getElementById('mg-bean-enabled');
            if (enEl) enEl.checked = cfg.enabled === true;
            const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = String(v); };
            setVal('mg-bean-min', typeof cfg.minBeans === 'number' ? cfg.minBeans : 5);
            setVal('mg-bean-ahead-hours', typeof cfg.aheadHours === 'number' ? cfg.aheadHours : 24);
            setVal('mg-bean-start-hour', typeof cfg.startHour === 'number' ? cfg.startHour : 8);
            setVal('mg-bean-min-gap', typeof cfg.minGapSeconds === 'number' ? cfg.minGapSeconds : 300);
            const task = d.task || {};
            const today = d.today || {};
            const stateEl = document.getElementById('mg-bean-state');
            if (stateEl) {
                const beans = task.ok ? `当前 ${task.aiBeanNum || 0} AI豆 · ${task.currentTaskId || ''} · ` : '';
                stateEl.textContent = `${beans}今日兑换 ${today.okCount || 0} 次；手动兑换绕过总开关，但仍走余额闸门。`;
            }
            const sumEl = document.getElementById('mg-bean-summary');
            if (sumEl) sumEl.textContent = `${cfg.enabled === true ? '开' : '关'} · ≥${cfg.minBeans || 5}豆`;
            this._syncShortFoldSummaries();
        } catch (e) { /* 不影响其它卡片 */ }
    }

    /** 保存咪咕 AI豆自动兑换设置 */
    async saveMiguAiBean() {
        const numOf = (id, def) => {
            const el = document.getElementById(id);
            if (!el || String(el.value).trim() === '') return def;
            const n = Number(el.value);
            return Number.isFinite(n) ? n : def;
        };
        const body = {
            mgAiBeanEnabled: !!(document.getElementById('mg-bean-enabled') || {}).checked,
            mgAiBeanMinBeans: numOf('mg-bean-min', 5),
            mgAiBeanAheadHours: numOf('mg-bean-ahead-hours', 24),
            mgAiBeanStartHour: numOf('mg-bean-start-hour', 8),
            mgAiBeanMinGapSeconds: numOf('mg-bean-min-gap', 300),
        };
        try {
            await this.request('/api/music/accounts/config', { method: 'POST', body: JSON.stringify(body) });
            await this.loadMiguAiBean();
            showSuccess('已保存，咪咕 AI豆兑换按新设置执行');
        } catch (e) {
            showError(`保存失败：${e.message}`);
        }
    }

    /** 手动兑换一次（仍过 aiBeanNum 余额闸门） */
    async claimMiguAiBeanNow(btn) {
        if (btn) btn.disabled = true;
        try {
            const res = await this.request('/api/music/accounts/mg/ai-bean/claim', { method: 'POST', body: '{}' });
            const d = (res && res.data) || {};
            if (d.ok) showSuccess(`兑换成功：${d.prizeName || '1天天籁体验会员'}`);
            else showError(d.error || '兑换未成功');
            await this.loadMiguAiBean();
            this.renderMgAccountTips();
        } catch (e) {
            showError(`兑换失败：${e.message}`);
        } finally {
            if (btn) btn.disabled = false;
        }
    }

    /** QQ 账号行悬停气泡：听歌上报 + 保活 + App 上报票状态 */
    renderTxAccountTips() {
        const pr = this._playbackReport || {};
        const sess = this._qqAppSession || {};
        const acc = (Array.isArray(sess.accounts) && sess.accounts[0]) || {};
        const lines = [
            `QQ 听歌上报 ${pr.enabled !== false ? '开' : '关'} · 取链保活 ${pr.txKeepaliveHours || 48}h`,
            `App 上报票 ${acc.cachedKey ? '已缓存' : '待换票'} · ${acc.disabled ? ('已禁用：' + (acc.disabledReason || '')) : '正常'}`,
            `QQ 号 ${acc.musicid || '-'}`,
        ];
        document.querySelectorAll('.music-acc-item[data-platform="tx"] .music-acc-acct').forEach(row => {
            if (!row.dataset) return;
            row.dataset.txTip = lines.join('\n');
        });
    }

    /** 酷我账号行悬停气泡：按 uid 显示该号独立的三本账（主号/备号互不混账） */
    renderKwAccountTips() {
        const cfg = this._kwFreeMode || {};
        const report = this._kwFreeModeReport || {};
        const byUid = report.byUid || {};
        const itemUidMap = report.itemUidMap || {};
        const lanesByUid = report.lanesByUid || {};
        const fmtEnd = (ms) => ms ? new Date(ms).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '空';
        // 剩余时长按「X天Y小时Z分」写，面板上「至空」这种写法看不出到底还有多久
        const fmtLeft = (ms) => {
            const left = ms - Date.now();
            if (left <= 0) return '已过期';
            const mins = Math.floor(left / 60000);
            const d = Math.floor(mins / 1440), h = Math.floor((mins % 1440) / 60), m = mins % 60;
            return `${d ? d + '天' : ''}${h ? h + '小时' : ''}${m}分`;
        };
        // report.nextRunAt 只有 /free-mode 会给；按需模式下本就是 0，这时写「模式 按需」而不是「下次 无」
        const modeLabel = { ondemand: '按需', schedule: '定时', both: '定时+按需' }[cfg.mode] || cfg.mode || '按需';
        const next = report.nextRunAt ? `下次 ${fmtEnd(report.nextRunAt)}` : `模式 ${modeLabel}`;
        const laneKeys = ['freemium', 'cyp', 'music'];
        document.querySelectorAll('.music-acc-item[data-platform="kw"] .music-acc-acct').forEach(row => {
            if (!row.dataset || !row.dataset.itemId) return;
            const itemId = row.dataset.itemId;
            const uid = itemUidMap[itemId] || '';
            const day = byUid[uid] || {};
            const bl = day.byLane || (day.today && day.today.byLane) || {};
            const lanes = lanesByUid[uid];
            // 平台侧今日已用次数（手机 App 点广告也落在这两本账上，lxserver 自己的账本记不到）；
            // freemium 的平台回包只给 remainCount 总池、不给日限，所以这里只能列 cyp / music
            const quotaText = lanes ? laneKeys.filter(k => {
                const v = lanes[k] || {};
                return v.ok && typeof v.dayLimit === 'number' && v.dayLimit > 0 && typeof v.dayRemain === 'number';
            }).map(k => {
                const v = lanes[k];
                return `${k} ${Math.max(0, v.dayLimit - v.dayRemain)}/${v.dayLimit}`;
            }).join(' · ') : '';
            // 三本账各自的剩余时长：无到期就写「无」，不再写「至空」
            const leftText = lanes ? laneKeys.map(k => {
                const v = lanes[k] || {};
                if (!v.ok) return `${k} 读取失败`;
                if (!v.endTime) return `${k} 无`;
                return `${k} 剩${fmtLeft(v.endTime)}（至 ${fmtEnd(v.endTime)}）`;
            }).join(' · ') : '';
            const lines = [
                `酷我 uid ${uid || '未知'}${quotaText ? ` · 平台今日已用 ${quotaText} 次` : ''}`,
                leftText ? `畅听剩余 ${leftText}` : `自动畅听 ${cfg.enabled === true ? '开' : '关'} · 每次${cfg.claimsPerRun || 1}次 · ${cfg.mode || 'ondemand'}`,
                `lxserver 今日领 freemium ${bl.freemium || 0} / cyp ${bl.cyp || 0} / music ${bl.music || 0} 次 · ${next}`,
            ];
            row.dataset.kwTip = lines.join('\n');
        });
    }

    /** 读取酷狗概念版会员状态并填进卡片（多账号逐个填，失败只影响那一行） */
    async loadKugouLiteVip() {
        const card = document.querySelector('.music-acc-item[data-platform="kglite"]');
        if (!card) return;

        // 自动领取设置回填（面板每次重渲染都是空值，这里统一按服务端当前配置填一次）
        const fillSettings = (d) => {
            // 收起状态下表单是 display:none 的，摘要行要跟着更新，否则用户只能展开才知道配了什么
            this._kgliteAuto = d || {};
            const summaryEl = document.getElementById('kglite-auto-summary');
            if (summaryEl) {
                summaryEl.textContent = this._kgliteAutoSummaryText(d);
                // 展开时表单里四项都在，摘要纯重复 → 隐藏
                summaryEl.style.display = '';
            }
            const autoEl = document.getElementById('kglite-auto-claim');
            if (autoEl) autoEl.checked = d.autoClaim !== false;
            const hourEl = document.getElementById('kglite-start-hour');
            if (hourEl) hourEl.value = String(typeof d.startHour === 'number' ? d.startHour : 6);
            const gapMinEl = document.getElementById('kglite-gap-min');
            if (gapMinEl) gapMinEl.value = typeof d.gapMinSeconds === 'number' ? d.gapMinSeconds : 60;
            const gapMaxEl = document.getElementById('kglite-gap-max');
            if (gapMaxEl) gapMaxEl.value = typeof d.gapMaxSeconds === 'number' ? d.gapMaxSeconds : 600;
            const minEl = document.getElementById('kglite-min-remain');
            if (minEl) minEl.value = typeof d.minRemainHours === 'number' ? d.minRemainHours : 0;
            const roundsEl = document.getElementById('kglite-rounds');
            if (roundsEl) roundsEl.value = typeof d.rounds === 'number' ? d.rounds : 3;
            // 登录态续期：开关 + 天数区间 + 每个账号的下次时间
            const tr = d.tokenRefresh || {};
            this._kgliteTokenRefresh = tr;
            const trEl = document.getElementById('kglite-token-refresh');
            if (trEl) trEl.checked = tr.enabled !== false;
            const rMinEl = document.getElementById('kglite-refresh-min');
            if (rMinEl) rMinEl.value = typeof tr.minDays === 'number' ? tr.minDays : 6;
            const rMaxEl = document.getElementById('kglite-refresh-max');
            if (rMaxEl) rMaxEl.value = typeof tr.maxDays === 'number' ? tr.maxDays : 8;
            const trStateEl = document.getElementById('kglite-refresh-state');
            if (trStateEl) {
                if (tr.enabled === false) {
                    trStateEl.textContent = '登录态续期已关闭（token 过期后只能重新登录）';
                } else {
                    const fmt = (ms) => new Date(ms).toLocaleString('zh-CN', {
                        hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'
                    });
                    const rows = (tr.accounts || []).map(a => {
                        const next = a.nextAt ? `下次 ${fmt(a.nextAt)}` : '未排程';
                        const last = a.lastAt ? `上次 ${fmt(a.lastAt)}` : '从未续期';
                        // 失败原因只在有备注且不是成功文案时带上，避免一行太长
                        const note = a.note && a.note.includes('失败') ? ` · ${a.note}` : '';
                        return `${a.label}：${next}（${last}）${note}`;
                    });
                    trStateEl.textContent = rows.length ? rows.join(' ｜ ') : '';
                }
            }
            const nextEl = document.getElementById('kglite-next-run');
            if (nextEl) {
                if (d.autoClaim === false) {
                    // 摘要已经写了「已关闭」，这里再写一遍是重复
                    nextEl.textContent = '';
                } else if (d.nextRunAt) {
                    const t = new Date(d.nextRunAt).toLocaleString('zh-CN', {
                        hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'
                    });
                    // 这一行只说「什么时候跑」，轮数/阈值/开始时间归摘要和表单管，不在这里重复
                    const rel = this._relTimeText(d.nextRunAt);
                    nextEl.textContent = `下一轮：${t}${rel ? ` · ${rel}` : ''}`;
                } else {
                    nextEl.textContent = '';
                }
            }
        };

        try {
            const res = await this.request('/api/music/accounts/kglite/vip');
            const d = res?.data || {};
            fillSettings(d);
            this.renderKugouLiteClaimGains(d.claimReport, d.accounts);
            this.renderKugouLiteTaskLines(d);

            // 后台还在跑「全部领取」：刷新页面/切回来也能接着看结果，不用重新点
            if (d.claimAll && d.claimAll.running && !this._kgliteClaimPolling) {
                void this.pollKugouLiteClaimAll(d.claimAll.startedAt || Date.now());
            }

            if (!d.configured) {
                const el = document.getElementById('music-acc-vip-kglite');
                if (el) {
                    el.className = 'music-acc-vip';
                    el.textContent = '登录后可查看概念版会员';
                }
                return;
            }

            (d.accounts || []).forEach(acct => {
                const el = document.getElementById(`music-acc-vip-${acct.id}`);
                if (!el) return;
                if (!acct.ok) {
                    el.className = 'music-acc-acct-vip is-bad';
                    el.textContent = '会员状态读取失败';
                    el.title = acct.error || '';
                    return;
                }
                if (acct.isVip) {
                    const h = Number(acct.remainHours) || 0;
                    const human = h >= 48 ? `约 ${Math.floor(h / 24)} 天` : `${h} 小时`;
                    el.className = 'music-acc-acct-vip is-ok';
                    // 徽章已经写了「会员」，这里只留天数：一行里同时放名字+徽章+天数+两个按钮
                    el.textContent = `剩 ${human}`;
                    el.title = acct.expireAt ? `VIP 到期：${new Date(acct.expireAt).toLocaleString('zh-CN', { hour12: false })}` : 'VIP 有效期';
                } else {
                    el.className = 'music-acc-acct-vip is-warn';
                    el.textContent = 'VIP 未生效';
                    el.title = '';
                }
            });
        } catch (e) {
            card.querySelectorAll('.music-acc-acct-vip').forEach(el => {
                el.className = 'music-acc-acct-vip is-bad';
                el.textContent = `读取失败：${e.message}`;
            });
        }
    }

    // ============================================================
    // 网易云「每日福利任务」独立设置区（与自动听歌刷等级解耦）
    // ============================================================

    fillNeteaseBenefitsForm() {
        const c = this._wyBenefits || {};
        const onEl = document.getElementById('wy-benefits-enabled');
        if (!onEl) return;
        onEl.checked = c.enabled !== false;
        const hourEl = document.getElementById('wy-benefits-start-hour');
        if (hourEl) hourEl.value = String(typeof c.startHour === 'number' ? c.startHour : 8);
        const ybEl = document.getElementById('wy-yunbei-listen');
        if (ybEl) ybEl.checked = c.yunbeiListenEnabled !== false;
        const heartEl = document.getElementById('wy-vip-heart');
        if (heartEl) heartEl.checked = c.vipHeartEnabled !== false;
        const sumEl = document.getElementById('wy-benefits-summary');
        if (sumEl) sumEl.textContent = onEl.checked ? `${hourEl ? hourEl.value.padStart(2, '0') : '08'}:00 自动跑` : '自动已关闭';
        this.applyBenefitsOverrideState();
        this._syncShortFoldSummaries();
    }

    applyBenefitsOverrideState() {
        const onEl = document.getElementById('wy-benefits-enabled');
        const enabled = onEl ? onEl.checked : true;
        document.querySelectorAll('#wy-account-overrides [data-field="benefitsEnabled"]').forEach(cb => {
            cb.disabled = !enabled;
            if (cb.parentElement) {
                cb.parentElement.style.opacity = enabled ? '' : '0.45';
                cb.parentElement.title = enabled
                    ? '控制该账号是否参与「每日福利任务」'
                    : '上方「开启每日福利」总开关已关闭，此勾选暂不生效';
            }
        });
    }

    async loadNeteaseBenefitsConfig() {
        if (!document.getElementById('wy-benefits-enabled')) return;
        try {
            const res = await this.request('/api/music/accounts');
            const data = (res && res.data) || {};
            this._wyBenefits = data.neteaseBenefits || this._wyBenefits || {};
            this._wyBenefitsManual = data.neteaseBenefitsState || {};
            this.fillNeteaseBenefitsForm();
            this.renderNeteaseAccountGains(data);
            if (this._wyBenefitsManual.running) void this.pollNeteaseBenefitsState();
        } catch (e) { /* 不影响其它卡片 */ }
    }

    onNeteaseBenefitsToggle() {
        const onEl = document.getElementById('wy-benefits-enabled');
        const sumEl = document.getElementById('wy-benefits-summary');
        if (sumEl && onEl) {
            const h = (document.getElementById('wy-benefits-start-hour') || {}).value || '08';
            sumEl.textContent = onEl.checked ? `${String(h).padStart(2, '0')}:00 自动跑` : '自动已关闭';
        }
        this.applyBenefitsOverrideState();
        this._syncShortFoldSummaries();
        if (this._lastAccountData) this.renderNeteaseAccountGains({ ...this._lastAccountData, neteaseBenefitsState: this._wyBenefitsManual });
    }

    /** 同步各卡片「自动与保活设置」折叠条上的短摘要（不改 DOM 显隐，不打断输入） */
    _syncShortFoldSummaries() {
        const prCfg = this._playbackReport || {};
        (this._lastMusicAccounts?.accounts || []).forEach(a => {
            const el = document.getElementById(`acc-fold-summary-settings_${a.id}`);
            if (el) el.textContent = this._settingsShortSummary(a, prCfg);
        });
        const gEl = document.getElementById('music-acc-global-summary');
        if (gEl) {
            const h = document.getElementById('music-acc-check-hours')?.value || '72';
            const hh = document.getElementById('music-acc-check-hour')?.value || '3';
            const enabled = document.getElementById('music-acc-check-enabled')?.checked !== false;
            gEl.textContent = enabled ? `巡检每 ${h}h · 凌晨 ${String(hh).padStart(2, '0')} 点档` : '自动巡检已关闭';
        }
    }

    /** 消息推送测试按钮：走 /notify/test，服务端用已保存的 token 发一条 */
    async testNotifyPush(btn) {
        if (btn && btn.disabled) return;
        const old = btn ? btn.textContent : '';
        if (btn) { btn.disabled = true; btn.textContent = '发送中…'; }
        try {
            const res = await this.request('/api/music/accounts/notify/test', { method: 'POST' });
            if (res.success) showSuccess(res.message || '已发送，请查收微信');
            else showError(res.message || '发送失败');
        } catch (e) {
            showError(`测试发送失败：${e.message || e}`);
        } finally {
            if (btn) { btn.disabled = false; btn.textContent = old || '发送测试消息'; }
        }
    }

    /** 告警中心：读当前冷却/静默条目 */
    async loadNotifyAgg() {
        const box = document.getElementById('notify-agg-list');
        if (!box) return;
        try {
            const res = await this.request('/api/music/accounts/notify/agg');
            const d = (res && res.data) || { items: [] };
            const items = d.items || [];
            if (!items.length) {
                box.textContent = `当前无冷却/静默告警（今日已推送 ${d.dailyPushCount || 0} 条）`;
                return;
            }
            box.innerHTML = `<div>今日已推送 ${d.dailyPushCount || 0} 条，冷却 ${d.cooldownMinutes || 30} 分钟</div>` +
                items.map(it => {
                    const label = (this.NOTIFY_LABELS || {})[it.category] || it.category || '-';
                    const until = new Date(it.until).toLocaleString();
                    return `<div style="display:flex;gap:8px;align-items:center;margin-top:4px;padding:4px 6px;background:rgba(128,128,128,.1);border-radius:4px;">
                        <span>${this.escapeHtml(label)} · ${this.escapeHtml(it.title)}（已吞 ${it.count || 0} 条${it.muted ? ' · 已静默' : ''}，至 ${until}）</span>
                        ${it.muted ? '' : `<button type="button" class="btn-secondary" style="padding:2px 8px;font-size:11px" data-cat="${this.escapeHtml(it.category || '')}" data-title="${this.escapeHtml(it.title)}" onclick="app.muteNotifyAlert(this)">已阅</button>`}
                    </div>`;
                }).join('');
        } catch (e) { box.textContent = `读取失败：${e.message || e}`; }
    }

    /** 告警中心：标记已阅 → 同类静默至次日 08:00 */
    async muteNotifyAlert(btn) {
        try {
            await this.request('/api/music/accounts/notify/mute', {
                method: 'POST',
                body: JSON.stringify({ category: btn.dataset.cat || '', title: btn.dataset.title || '' }),
            });
            showSuccess('已阅，同类告警静默至次日 08:00');
            await this.loadNotifyAgg();
        } catch (e) { showError(`操作失败：${e.message || e}`); }
    }

    async saveNeteaseBenefits(btn) {
        if (btn && btn.disabled) return;
        const old = btn ? btn.textContent : '';
        if (btn) { btn.disabled = true; btn.textContent = '保存中…'; }        const hourEl = document.getElementById('wy-benefits-start-hour');
        try {
            const patch = {
                neteaseBenefitsEnabled: !!(document.getElementById('wy-benefits-enabled') || {}).checked,
                neteaseBenefitsStartHour: hourEl ? Number(hourEl.value) : undefined,
                neteaseYunbeiListenEnabled: !!(document.getElementById('wy-yunbei-listen') || {}).checked,
                neteaseVipHeartEnabled: !!(document.getElementById('wy-vip-heart') || {}).checked,
            };
            // 单账号「参与福利」勾选与自动听歌共用 accountOverrides，保存时一并带上，避免互相覆盖丢失
            const overrides = { ...((this._wyListening && this._wyListening.accountOverrides) || {}) };
            document.querySelectorAll('#wy-account-overrides .music-acc-override-row').forEach(row => {
                const id = row.getAttribute('data-acc-id');
                if (!id) return;
                const benEl = row.querySelector('[data-field="benefitsEnabled"]');
                if (benEl && !benEl.checked) overrides[id] = { ...(overrides[id] || {}), benefitsEnabled: false };
                else if (overrides[id] && overrides[id].benefitsEnabled === false) {
                    const next = { ...overrides[id] };
                    delete next.benefitsEnabled;
                    if (Object.keys(next).length) overrides[id] = next; else delete overrides[id];
                }
            });
            patch.neteaseAccountOverrides = overrides;
            await this.request('/api/music/accounts/config', { method: 'POST', body: JSON.stringify(patch) });
            this._wyBenefits = {
                ...(this._wyBenefits || {}),
                enabled: patch.neteaseBenefitsEnabled,
                startHour: patch.neteaseBenefitsStartHour,
                yunbeiListenEnabled: patch.neteaseYunbeiListenEnabled,
                vipHeartEnabled: patch.neteaseVipHeartEnabled,
            };
            this._wyListening = { ...(this._wyListening || {}), accountOverrides: overrides };
            this.fillNeteaseBenefitsForm();
            if (this._lastAccountData) this.renderNeteaseAccountGains({ ...this._lastAccountData, neteaseBenefitsState: this._wyBenefitsManual });
            showSuccess('每日福利设置已保存，定时任务已按新设置排程');
        } catch (e) {
            showError(`保存失败：${e.message}`);
        } finally {
            if (btn) { btn.disabled = false; btn.textContent = old || '保存福利设置'; }
        }
    }

    async runNeteaseBenefitsNow(btn) {
        if (btn && btn.disabled) return;
        const stateEl = document.getElementById('wy-benefits-state');
        const old = btn ? btn.textContent : '';
        if (btn) { btn.disabled = true; btn.textContent = '已启动…'; }
        try {
            const res = await this.request('/api/music/accounts/netease/benefits/run', { method: 'POST' });
            this._wyBenefitsManual = { running: true, startedAt: Date.now(), current: '后台执行中…' };
            if (stateEl) stateEl.textContent = res?.data?.message || '已在后台执行…';
            if (this._lastAccountData) this.renderNeteaseAccountGains({ ...this._lastAccountData, neteaseBenefitsState: this._wyBenefitsManual });
            showInfo('福利任务已在后台开始（账号之间错峰执行），进度会直接显示在账号行下方');
            void this.pollNeteaseBenefitsState();
        } catch (e) {
            if (stateEl) stateEl.textContent = `启动失败：${e.message}`;
            showError(`启动失败：${e.message}`);
        } finally {
            if (btn) { btn.disabled = false; btn.textContent = old || '立即跑一次福利'; }
        }
    }

    async pollNeteaseBenefitsState() {
        if (this._wyBenefitsPolling) return;
        this._wyBenefitsPolling = true;
        const t0 = Date.now();
        const stateEl = document.getElementById('wy-benefits-state');
        try {
            for (;;) {
                await new Promise(r => setTimeout(r, 5000));
                let st = null;
                try {
                    const res = await this.request('/api/music/accounts/netease/benefits/state');
                    st = res?.data || {};
                } catch (e) { continue; }
                this._wyBenefitsManual = st;
                if (stateEl) stateEl.textContent = st.running ? `正在执行：${st.current || '处理中'}（每首云贝听歌需等满 30 秒，账号间有错峰间隔）` : '本轮福利任务已结束，明细已更新到各账号下方。';
                if (this._lastAccountData) this.renderNeteaseAccountGains({ ...this._lastAccountData, neteaseBenefitsState: st });
                if (!st.running || Date.now() - t0 > 60 * 60 * 1000) {
                    if (!st.running) {
                        await this.refreshMusicAccounts();
                        showSuccess(st.halted ? `本轮未执行：${st.halted}` : `每日福利已跑完${st.lastSummary ? `：${st.lastSummary}` : ''}`);
                    }
                    return;
                }
            }
        } finally {
            this._wyBenefitsPolling = false;
        }
    }

    // ============================================================
    // 网易云「自动听歌刷等级」设置区（对齐概念版自动领会员的交互）
    // ============================================================

    /** 收起状态下标题行的摘要文字 */
    _wyListeningSummaryText(cfg) {
        const c = cfg || {};
        if (c.enabled !== true) return '已关闭（默认关）';
        const hour = typeof c.startHour === 'number' ? c.startHour : 9;
        const target = typeof c.dailyTarget === 'number' ? c.dailyTarget : 20;
        const pLo = typeof c.playMinSeconds === 'number' ? c.playMinSeconds : 60;
        const pHi = typeof c.playMaxSeconds === 'number' ? c.playMaxSeconds : 90;
        let text = `${String(hour).padStart(2, '0')}:00 起 · ${target} 首/天 · 每首 ${pLo}~${pHi} 秒`;
        if (c.gapMinSeconds != null || c.gapMaxSeconds != null) {
            text += ` · 歌曲间隔 ${this._gapText(c.gapMinSeconds, c.gapMaxSeconds)}`;
        }
        return text;
    }

    /** 折叠 / 展开设置区 */
    toggleNeteaseListening() {
        this._wyListeningOpen = !this._wyListeningOpen;
        const body = document.getElementById('wy-listening-body');
        const btn = document.getElementById('wy-listening-toggle');
        if (body) body.style.display = this._wyListeningOpen ? '' : 'none';
        if (btn) btn.textContent = this._wyListeningOpen ? '收起 ▴' : '设置 ▾';
        const summaryEl = document.getElementById('wy-listening-summary');
        if (summaryEl) {
            summaryEl.style.display = '';
            if (!this._wyListeningOpen) this.refreshNeteaseListeningSummary();
        }
    }

    /** 表单改动时实时刷新摘要 */
    refreshNeteaseListeningSummary() {
        const el = document.getElementById('wy-listening-summary');
        if (!el) return;
        const prev = this._wyListening || {};
        const numOf = (id, fallback) => {
            const x = document.getElementById(id);
            if (!x || String(x.value).trim() === '') return fallback;
            const n = Number(x.value);
            return Number.isFinite(n) ? n : fallback;
        };
        const onEl = document.getElementById('wy-listening-enabled');
        el.textContent = this._wyListeningSummaryText({
            enabled: onEl ? onEl.checked : prev.enabled,
            startHour: numOf('wy-listening-start-hour', prev.startHour),
            dailyTarget: numOf('wy-listening-daily-target', prev.dailyTarget),
            playMinSeconds: numOf('wy-listening-play-min', prev.playMinSeconds),
            playMaxSeconds: numOf('wy-listening-play-max', prev.playMaxSeconds),
            gapMinSeconds: numOf('wy-listening-gap-min', prev.gapMinSeconds),
            gapMaxSeconds: numOf('wy-listening-gap-max', prev.gapMaxSeconds),
        });
        this._syncShortFoldSummaries();
    }

    // ============================================================
    // 网易云「听歌上报」设置区：总闸 + 分平台开关（默认开，可手动开关）
    // ============================================================

    /** 收起状态下标题行的摘要文字 */
    _playbackReportSummaryText(cfg) {
        const c = cfg || {};
        if (c.enabled === false) return '已关闭（总闸关）';
        const sources = (c.sources && typeof c.sources === 'object') ? c.sources : { wy: true };
        const names = { wy: '网易云', kglite: '酷狗概念版', mg: '咪咕', tx: 'QQ音乐', kg: '酷狗标准版', kw: '酷我' };
        const on = Object.keys(names).filter(k => sources[k] === true);
        if (!on.length) return '已关闭（无平台开启）';
        return `已开启 · ${on.map(k => names[k] || k).join(' / ')}`;
    }

    /** 折叠 / 展开设置区 */
    async saveQqKeepaliveHours() {
        const el = document.getElementById('tx-keepalive-hours');
        if (!el) return;
        const n = Math.min(720, Math.max(1, Math.round(Number(el.value) || 48)));
        el.value = n;
        try {
            const res = await this.request('/api/music/accounts/config', {
                method: 'POST',
                body: JSON.stringify({ qqKeepaliveHours: n })
            });
            const saved = Number(res?.data?.txKeepaliveHours ?? n);
            el.value = saved;
            if (this._playbackReport) this._playbackReport.txKeepaliveHours = saved;
            this._syncShortFoldSummaries();
            showSuccess(`QQ 取链保活间隔已保存为 ${saved} 小时（立即生效）`);
        } catch (e) {
            showError(`保存保活间隔失败：${e.message || e}`);
        }
    }

    toggleNeteasePlaybackReport() {
        this._prOpen = !this._prOpen;
        const body = document.getElementById('wy-playback-body');
        const btn = document.getElementById('wy-playback-toggle');
        if (body) body.style.display = this._prOpen ? '' : 'none';
        if (btn) btn.textContent = this._prOpen ? '收起 ▴' : '设置 ▾';
        const summaryEl = document.getElementById('wy-playback-summary');
        if (summaryEl) summaryEl.style.display = this._prOpen ? 'none' : '';
    }

    /** 保存听歌上报：总闸 + 分平台开关（勾一下就落盘，不必再点保存） */
    async saveNeteasePlaybackReport() {
        const onEl = document.getElementById('wy-playback-enabled');
        const wyEl = document.getElementById('wy-playback-source-wy');
        const liteEl = document.getElementById('wy-playback-source-kglite');
        const mgEl = document.getElementById('wy-playback-source-mg');
        const txEl = document.getElementById('wy-playback-source-tx');
        const kgEl = document.getElementById('wy-playback-source-kg');
        const kwEl = document.getElementById('wy-playback-source-kw');
        const patch = {};
        if (onEl) patch.playbackReportEnabled = !!onEl.checked;
        const srcPatch = {};
        if (wyEl) srcPatch.wy = !!wyEl.checked;
        if (liteEl) srcPatch.kglite = !!liteEl.checked;
        if (mgEl) srcPatch.mg = !!mgEl.checked;
        if (txEl) srcPatch.tx = !!txEl.checked;
        if (kgEl) srcPatch.kg = !!kgEl.checked;
        if (kwEl) srcPatch.kw = !!kwEl.checked;
        if (Object.keys(srcPatch).length) patch.playbackReportSources = srcPatch;
        try {
            const res = await this.request('/api/music/accounts/config', {
                method: 'POST',
                body: JSON.stringify(patch)
            });
            const d = (res && res.data) || {};
            // 后端以 playbackReportSources（已规整过的 map）回传，没回就按本地勾选状态兜底
            const sources = d.playbackReportSources || srcPatch;
            this._playbackReport = {
                enabled: d.playbackReportEnabled !== false,
                sources,
            };
            const summaryEl = document.getElementById('wy-playback-summary');
            if (summaryEl) summaryEl.textContent = `${this._playbackReportSummaryText(this._playbackReport)} · 满 30s 上报 · 同曲冷却 30 分钟`;
            this._syncShortFoldSummaries();
            const stateEl = document.getElementById('wy-playback-state');
            if (stateEl) stateEl.textContent = `已保存：${this._playbackReportSummaryText(this._playbackReport)}`;
        } catch (e) {
            const stateEl = document.getElementById('wy-playback-state');
            if (stateEl) stateEl.textContent = `保存失败：${e.message || e}`;
            showError(`保存听歌上报设置失败：${e.message || e}`);
        }
    }

    // 今日上报拒绝原因摘要（只读 events 聚合，脱敏，不暴露歌名/账号凭据）
    async loadPlaybackReportEvents() {
        const el = document.getElementById('wy-playback-events');
        if (!el) return;
        try {
            const res = await this.request('/api/music/accounts/playback-report/events');
            const d = (res && res.data) || {};
            const reasons = Array.isArray(d.reasons) ? d.reasons : [];
            const top = reasons.slice(0, 5).map(r => `${r.reason}(${r.count})`).join('、');
            const rb = d.readback || {};
            const rbText = (rb.ok || rb.failed) ? ` ｜ 酷狗读回抽验 通过${rb.ok}/失败${rb.failed}` : '';
            el.textContent = `今日上报 ${d.reported || 0} 成功 / ${d.rejected || 0} 拒绝${top ? ` · 拒绝原因：${top}` : ''}${rbText}`;
        } catch { /* 不影响其它卡片 */ }
    }

    // 载入生效配置并回填全局总闸 + 平台卡片开关（面板里改完 / 别处改过，重渲染后不会停在旧值）
    async loadNeteaseListening() {
        const card = document.querySelector('.music-acc-item[data-platform="wy"]');
        if (!card) return;
        try {
            const res = await this.request('/api/music/accounts');
            const cfg = (res && res.data && res.data.neteaseListening) || {};
            this._wyListening = cfg;
            // 同一份响应里带账本报告与福利配置：刷新行内常驻状态行 + 福利开关回填
            if (res && res.data && res.data.neteaseBenefits) this._wyBenefits = res.data.neteaseBenefits;
            this.fillNeteaseBenefitsForm();
            this.renderNeteaseAccountGains(res && res.data);
            this.applyBenefitsOverrideState();
            // 听歌上报的配置也顺带回填一次（面板里改完 / 别处改过，重渲染后不会停在旧值）
            const pr = (res && res.data && res.data.playbackReport) || null;
            if (pr) {
                this._playbackReport = pr;
                const prOnEl = document.getElementById('wy-playback-enabled');
                const prWyEl = document.getElementById('wy-playback-source-wy');
                const prLiteEl = document.getElementById('wy-playback-source-kglite');
                const prMgEl = document.getElementById('wy-playback-source-mg');
                const prTxEl = document.getElementById('wy-playback-source-tx');
                const prKgEl = document.getElementById('wy-playback-source-kg');
                const prKwEl = document.getElementById('wy-playback-source-kw');
                if (prOnEl) prOnEl.checked = pr.enabled !== false;
                if (prWyEl) prWyEl.checked = !(pr.sources && pr.sources.wy === false);
                if (prLiteEl) prLiteEl.checked = !!(pr.sources && pr.sources.kglite === true);
                if (prMgEl) prMgEl.checked = !!(pr.sources && pr.sources.mg === true);
                if (prTxEl) prTxEl.checked = !!(pr.sources && pr.sources.tx === true);
                if (prKgEl) prKgEl.checked = !!(pr.sources && pr.sources.kg === true);
                if (prKwEl) prKwEl.checked = !!(pr.sources && pr.sources.kw === true);
                const txKaEl = document.getElementById('tx-keepalive-hours');
                if (txKaEl && typeof pr.txKeepaliveHours === 'number') txKaEl.value = pr.txKeepaliveHours;
                const prSum = document.getElementById('wy-playback-summary');
                if (prSum) prSum.textContent = `${this._playbackReportSummaryText(pr)} · 满 30s 上报 · 同曲冷却 30 分钟`;
            }
            void this.loadPlaybackReportEvents();
            this._syncShortFoldSummaries();
            const fill = (id, val) => { const el = document.getElementById(id); if (el) el.value = val };
            const onEl = document.getElementById('wy-listening-enabled');
            if (onEl) onEl.checked = cfg.enabled === true;
            fill('wy-listening-start-hour', typeof cfg.startHour === 'number' ? String(cfg.startHour) : '9');
            fill('wy-listening-daily-target', typeof cfg.dailyTarget === 'number' ? cfg.dailyTarget : 20);
            fill('wy-listening-play-min', typeof cfg.playMinSeconds === 'number' ? cfg.playMinSeconds : 60);
            fill('wy-listening-play-max', typeof cfg.playMaxSeconds === 'number' ? cfg.playMaxSeconds : 90);
            fill('wy-listening-gap-min', typeof cfg.gapMinSeconds === 'number' ? cfg.gapMinSeconds : 10);
            fill('wy-listening-gap-max', typeof cfg.gapMaxSeconds === 'number' ? cfg.gapMaxSeconds : 20);
            fill('wy-listening-playlist-id', cfg.playlistId || '3988682');
            fill('wy-listening-check-wait', typeof cfg.checkWaitSeconds === 'number' ? cfg.checkWaitSeconds : 45);
            // 单账号差异化设置回填：未配置的账号勾选听歌/签到、首数留空跟随全局
            const ovBox = document.getElementById('wy-account-overrides');
            if (ovBox) {
                const ov = cfg.accountOverrides || {};
                ovBox.querySelectorAll('.music-acc-override-row').forEach(row => {
                    const id = row.getAttribute('data-acc-id');
                    const o = ov[id] || {};
                    const listenEl = row.querySelector('[data-field="listeningEnabled"]');
                    const benEl = row.querySelector('[data-field="benefitsEnabled"]');
                    const targetEl = row.querySelector('[data-field="dailyTarget"]');
                    if (listenEl) listenEl.checked = o.listeningEnabled !== false;
                    if (benEl) benEl.checked = o.benefitsEnabled !== false;
                    if (targetEl) targetEl.value = typeof o.dailyTarget === 'number' ? String(o.dailyTarget) : '';
                });
            }
            this.applyBenefitsOverrideState();
            if (this._lastAccountData) this.renderNeteaseAccountGains({ ...this._lastAccountData, neteaseBenefitsState: this._wyBenefitsManual });
            const summaryEl = document.getElementById('wy-listening-summary');
            if (summaryEl) {
                summaryEl.textContent = this._wyListeningSummaryText(cfg);
                summaryEl.style.display = '';
            }
            // 回填上次「立即跑一轮」的持久化结果（刷新后仍可见）
            const stateEl = document.getElementById('wy-listening-state');
            if (stateEl) {
                try {
                    const last = JSON.parse(localStorage.getItem('wy-listening-last-run') || 'null');
                    if (last && last.text) stateEl.textContent = `上次（${new Date(last.at).toLocaleString()}）：${last.text}`;
                } catch (e) { /* 忽略坏数据 */ }
            }
        } catch (e) {
            const stateEl = document.getElementById('wy-listening-state');
            if (stateEl) stateEl.textContent = `读取配置失败：${e.message}`;
        }
    }

    /** 保存设置 */
    async saveNeteaseListening(btn) {
        if (btn && btn.disabled) return;
        if (btn) { btn.disabled = true; btn.textContent = '保存中…'; }
        try {
            const numVal = (id) => {
                const el = document.getElementById(id);
                if (!el || String(el.value).trim() === '') return undefined;
                const n = Number(el.value);
                return Number.isFinite(n) ? n : undefined;
            };
            const onEl = document.getElementById('wy-listening-enabled');
            const playlistEl = document.getElementById('wy-listening-playlist-id');
            const patch = {
                neteaseListeningEnabled: onEl ? onEl.checked : undefined,
                neteaseListeningStartHour: numVal('wy-listening-start-hour'),
                neteaseListeningDailyTarget: numVal('wy-listening-daily-target'),
                neteaseListeningPlayMin: numVal('wy-listening-play-min'),
                neteaseListeningPlayMax: numVal('wy-listening-play-max'),
                neteaseListeningGapMin: numVal('wy-listening-gap-min'),
                neteaseListeningGapMax: numVal('wy-listening-gap-max'),
                neteaseListeningPlaylistId: playlistEl ? playlistEl.value.trim() : undefined,
                neteaseListeningCheckWaitSeconds: numVal('wy-listening-check-wait'),
            };
            const overrides = {};
            document.querySelectorAll('#wy-account-overrides .music-acc-override-row').forEach(row => {
                const id = row.getAttribute('data-acc-id');
                if (!id) return;
                const o = {};
                const listenEl = row.querySelector('[data-field="listeningEnabled"]');
                const benEl = row.querySelector('[data-field="benefitsEnabled"]');
                const targetEl = row.querySelector('[data-field="dailyTarget"]');
                if (listenEl && !listenEl.checked) o.listeningEnabled = false;
                if (benEl && !benEl.checked) o.benefitsEnabled = false;
                if (targetEl && String(targetEl.value).trim() !== '') {
                    const n = Number(targetEl.value);
                    if (Number.isFinite(n)) o.dailyTarget = Math.min(100, Math.max(1, Math.floor(n)));
                }
                if (Object.keys(o).length) overrides[id] = o;
            });
            patch.neteaseAccountOverrides = overrides;
            const res = await this.request('/api/music/accounts/config', {
                method: 'POST',
                body: JSON.stringify(patch)
            });
            const cfg = (res && res.data && res.data.neteaseListening) || {};
            this._wyListening = cfg;
            this.applyBenefitsOverrideState();
            if (this._lastAccountData) this.renderNeteaseAccountGains({ ...this._lastAccountData, neteaseListeningReport: cfg && cfg.dailyTarget ? { ...(this._lastAccountData.neteaseListeningReport || {}), dailyTarget: cfg.dailyTarget, accountTargets: Object.fromEntries(Object.entries(cfg.accountOverrides || {}).map(([k, v]) => [k, (v && v.dailyTarget) || cfg.dailyTarget])) } : this._lastAccountData.neteaseListeningReport, neteaseBenefitsState: this._wyBenefitsManual });
            const summaryEl = document.getElementById('wy-listening-summary');
            if (summaryEl) {
                summaryEl.textContent = this._wyListeningSummaryText(cfg);
                summaryEl.style.display = '';
            }
            showSuccess('已保存网易云自动听歌设置');
        } catch (e) {
            showError(`保存失败：${e.message}`);
        } finally {
            if (btn) { btn.disabled = false; btn.textContent = '保存设置'; }
        }
    }

    /** 立即跑一轮：后端后台异步执行，本方法只负责触发并轮询进度到结束（关闭页面不影响后端播放） */
    async runNeteaseListeningNow(btn) {
        if (btn && btn.disabled) return;
        const old = btn ? btn.textContent : '';
        const stateEl = document.getElementById('wy-listening-state');
        try {
            const res = await this.request('/api/music/accounts/netease/listening/run', { method: 'POST' });
            const d = (res && res.data) || {};
            if (!d.started && d.message) {
                showSuccess(d.message);
            } else {
                showSuccess('已在后台开始执行自动听歌，关闭本页也会继续跑完');
            }
            if (btn) { btn.disabled = true; btn.textContent = '后台运行中…'; }
            if (stateEl) stateEl.textContent = d.message || '后台准备中…';
            this._wyListeningManual = { running: true };
            // 每 15 秒查一次状态，跑完为止（最多轮询 3 小时防页面常驻空转）
            const deadline = Date.now() + 3 * 3600 * 1000;
            while (Date.now() < deadline) {
                await new Promise(r => setTimeout(r, 15000));
                let st = {};
                try {
                    const r = await this.request('/api/music/accounts/netease/listening/state');
                    st = (r && r.data) || {};
                } catch (e) { continue; }
                this._wyListeningManual = st;
                if (stateEl) stateEl.textContent = st.running ? (st.current || '后台正在播放…') : (st.lastSummary || '本轮结束');
                if (this._lastAccountData && st.report) {
                    this.renderNeteaseAccountGains({ ...this._lastAccountData, neteaseListeningReport: st.report, neteaseListeningState: st });
                }
                if (!st.running) {
                    try { localStorage.setItem('wy-listening-last-run', JSON.stringify({ at: Date.now(), text: stateEl ? stateEl.textContent : '' })); } catch (e) { }
                    showSuccess('本轮自动听歌已结束');
                    break;
                }
            }
        } catch (e) {
            if (stateEl) stateEl.textContent = `运行失败：${e.message}`;
            showError(`运行失败：${e.message}`);
        } finally {
            if (btn) { btn.disabled = false; btn.textContent = old || '立即跑一轮'; }
        }
    }

    /**
     * 领取概念版 VIP。
     * @param {string} itemId 账号 id；传 '__all__' 表示给所有账号都领一次
     */
    async claimKugouLiteVip(btn, itemId) {
        if (btn && btn.disabled) return;
        const label = btn ? btn.textContent : '';
        if (btn) { btn.disabled = true; btn.textContent = '领取中…'; }
        try {
            const all = itemId === '__all__';
            const res = await this.request('/api/music/accounts/kglite/claim', {
                method: 'POST',
                body: JSON.stringify(all ? { all: true } : (itemId ? { itemId } : {}))
            });
            const d = res?.data || {};
            if (all) {
                // 整轮是后台跑的（账号之间 300~1200 秒错峰，3 个号最坏 40 分钟），
                // 这里只负责开跑 + 轮询，不占用按钮和请求
                if (!d.started) {
                    showInfo(d.message || '上一轮「全部领取」还在进行中，完成后再点');
                    return;
                }
                showInfo(d.message || '已在后台逐个领取，完成后会自动提示结果');
                const since = Date.now();
                void this.pollKugouLiteClaimAll(since);
                return;
            }
            // 单账号领取：结果已自动落盘到 lastRound，卡片下方常驻展示明细；toast 只给一句话结论
            const detail = (d.steps || [])
                .map(s => `${s.name}：${s.ok ? '成功' : '未成功'}（${s.message}）`)
                .join('；');
            if (d.ok) {
                const lag = d.balanceDelayed ? '（平台余额有延迟，稍后自动追平）' : '';
                showSuccess(`领取完成，本次 +${d.gainedHours} 小时${typeof d.remainHours === 'number' ? `，剩余 ${d.remainHours} 小时` : ''}${lag}（明细见下方卡片）`);
            } else {
                showInfo(`${d.error || '本次没有领到 VIP'}${detail ? '（各步明细见下方卡片）' : ''}`);
            }
            // 刷新列表会顺带重新拉一次会员状态，不再单独调 loadKugouLiteVip
            await this.refreshMusicAccounts();
        } catch (e) {
            showError(`领取失败：${e.message}`);
        } finally {
            if (btn) { btn.disabled = false; btn.textContent = label || '领取 VIP'; }
        }
    }

    /**
     * 轮询「立即全部领取」的后台进度。
     * 整轮最坏几十分钟（账号之间 300~1200 秒错峰），页面每 5 秒问一次状态，跑完再报明细。
     * @param since 点按钮的时间戳，只认这之后结束的那一轮，避免把上一轮的结果当成本次
     */
    async pollKugouLiteClaimAll(since) {
        if (this._kgliteClaimPolling) return; // 同一时刻只留一个轮询（刷新页面/重复点击都不会叠加）
        this._kgliteClaimPolling = true;
        const POLL_MS = 5000;
        const MAX_MS = 100 * 60 * 1000; // 兜底：最多守 100 分钟（3 个号最坏约 40 分钟）
        const t0 = Date.now();
        try {
            for (;;) {
                await new Promise(r => setTimeout(r, POLL_MS));
                let st = null;
                try {
                    const res = await this.request('/api/music/accounts/kglite/vip');
                    const d = res?.data || {};
                    st = d.claimAll || null;
                    if (st) this.renderKugouLiteTaskLines({ ...(this._kgliteLastVip || {}), ...d });
                } catch (e) { /* 网络抖动就继续等，别打断后台那一轮 */ }
                if (st && !st.running && (st.finishedAt || 0) >= since) {
                    this._reportKugouLiteClaimAll(st.lastRound);
                    await this.refreshMusicAccounts();
                    return;
                }
                if (Date.now() - t0 > MAX_MS) {
                    showInfo('领取还在后台进行，稍后刷新页面查看结果');
                    return;
                }
            }
        } finally {
            this._kgliteClaimPolling = false;
        }
    }

    /** 把「全部领取」一轮的结果讲成人话 */
    _reportKugouLiteClaimAll(round) {
        if (!round) { showInfo('领取已结束，但没拿到明细，请刷新查看'); return; }
        if (round.halted) { showInfo(`没有执行：${round.halted}`); return; }
        const rows = round.accounts || [];
        const gained = rows.reduce((s, r) => s + (Number(r.gainedHours) || 0), 0);
        const failed = rows.filter(r => !r.skipped && r.error);
        const skipped = rows.filter(r => r.skipped);
        if (failed.length) {
            showError(`本轮合计 +${gained} 小时；${failed.length} 个号未成功、${skipped.length} 个跳过（逐号原因已列在卡片下方，点开「最近一次领取」查看）`);
            return;
        }
        const skipText = skipped.length ? `，${skipped.length} 个跳过` : '';
        showSuccess(`全部账号处理完毕，合计 +${gained} 小时${skipText}（明细已留在卡片下方）`);
    }

    /** 把某个号设为主账号（取链只走主账号） */
    async setPrimaryMusicAccount(platform, itemId) {
        try {
            await this.request('/api/music/accounts/primary', {
                method: 'POST',
                body: JSON.stringify({ platform, itemId })
            });
            showSuccess('已切换主账号');
            await this.refreshMusicAccounts();
        } catch (e) {
            showError(`切换失败：${e.message}`);
        }
    }

    /** 删除单个账号（该平台的其他账号不受影响） */
    async removeMusicAccountItem(platform, itemId) {
        const plat = (this._lastMusicAccounts?.accounts || []).find(x => x.id === platform)
        const platName = plat?.name || platform
        const item = (plat?.accounts || []).find(i => i.id === itemId)
        const itemLabel = item?.label || itemId
        const ok = await (window.showConfirm
            ? window.showConfirm(`删除「${platName}」的账号「${itemLabel}」？`, '只删除这一个账号，同平台的其他账号继续保留。确认继续？')
            : Promise.resolve(window.confirm(`确认删除「${platName}」的账号「${itemLabel}」？`)));
        if (!ok) return;
        try {
            await this.request('/api/music/accounts', {
                method: 'DELETE',
                body: JSON.stringify({ platform, itemId })
            });
            showSuccess('已删除该账号');
            await this.refreshMusicAccounts();
        } catch (e) {
            showError(`删除失败：${e.message}`);
        }
    }

    /**
     * 手动续期登录态：
     *   mode='due' → 与定时同口径，续所有已到期的账号（含备号）
     *   mode='all' → 所有已配置账号各续一次（含未到期的备号，号间随机错峰）
     */
    async refreshKugouLiteTokenNow(btn, mode = 'due') {
        if (btn && btn.disabled) return;
        const text = btn ? btn.textContent : '';
        if (btn) { btn.disabled = true; btn.textContent = '续期中…'; }
        if (mode === 'all') showInfo('开始全部续期：主号与备号将按随机间隔逐个续期，可能需要几分钟，期间不要重复点击…');
        try {
            const body = mode === 'all' ? { all: true, async: true } : { due: true, async: true };
            const res = await this.request('/api/music/accounts/kglite/refresh-token', {
                method: 'POST',
                body: JSON.stringify(body)
            });
            const startD = res?.data || {};
            if (startD.halted) { showInfo(startD.halted); return; }
            if (!startD.jobKey) { await this.loadKugouLiteVip(); return; }
            // 后台异步分批续期：每 4 秒轮询进度，完成后统一汇总结果
            const jobKey = startD.jobKey;
            for (;;) {
                await new Promise(r => setTimeout(r, 4000));
                if (btn) btn.textContent = '后台续期中…';
                const jr = await this.request('/api/music/accounts/kglite/refresh-token', {
                    method: 'POST',
                    body: JSON.stringify({ jobKey })
                });
                const d = jr?.data || {};
                if (!d.running) {
                    const list = d.accounts || [];
                    if (d.halted) showInfo(d.halted);
                    else if (!list.length) showInfo(mode === 'due' ? '当前没有已到期的账号需要续期' : '没有可续期的账号');
                    else {
                        const okList = list.filter(a => a.ok);
                        const failList = list.filter(a => !a.ok);
                        if (okList.length) showSuccess(okList.map(a => `${a.label}：${a.message}`).join('；'));
                        if (failList.length) showError(failList.map(a => `${a.label}：${a.message}`).join('；'));
                    }
                    break;
                }
            }
            await this.loadKugouLiteVip();
        } catch (e) {
            showError(`续期失败：${e.message}`);
        } finally {
            if (btn) { btn.disabled = false; btn.textContent = text || '续期到期账号'; }
        }
    }

    /**
     * 登录态续期勾选 / 续期天数改动后立即自动保存（无需再去点上方「保存设置」）。
     * 失败时重新拉取服务端配置回滚勾选状态，避免界面显示已勾但服务端未生效。
     */
    async onKugouLiteTokenRefreshChange() {
        this.refreshKugouLiteAutoSummary();
        if (this._kgliteTokenRefreshSaving) {
            // 上一次还没存完，标记一次结束后按最新表单再存
            this._kgliteTokenRefreshDirty = true;
            return;
        }
        this._kgliteTokenRefreshSaving = true;
        try {
            do {
                this._kgliteTokenRefreshDirty = false;
                const trEl = document.getElementById('kglite-token-refresh');
                const trMinEl = document.getElementById('kglite-refresh-min');
                const trMaxEl = document.getElementById('kglite-refresh-max');
                const prev = this._kgliteTokenRefresh || {};
                const numInRange = (el, fallback, lo, hi) => {
                    if (!el || String(el.value).trim() === '') return fallback;
                    const n = Number(el.value);
                    return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.floor(n))) : fallback;
                };
                let minDays = numInRange(trMinEl, prev.minDays ?? 6, 1, 30);
                let maxDays = numInRange(trMaxEl, prev.maxDays ?? 8, 1, 60);
                if (minDays > maxDays) {
                    [minDays, maxDays] = [maxDays, minDays];
                    if (trMinEl) trMinEl.value = minDays;
                    if (trMaxEl) trMaxEl.value = maxDays;
                }
                const res = await this.request('/api/music/accounts/config', {
                    method: 'POST',
                    body: JSON.stringify({
                        kgliteTokenRefresh: trEl ? trEl.checked : undefined,
                        kgliteTokenRefreshMinDays: minDays,
                        kgliteTokenRefreshMaxDays: maxDays,
                    })
                });
                const d = res?.data || {};
                this._kgliteTokenRefresh = {
                    enabled: d.kgliteTokenRefresh !== false,
                    minDays: typeof d.kgliteTokenRefreshMinDays === 'number' ? d.kgliteTokenRefreshMinDays : minDays,
                    maxDays: typeof d.kgliteTokenRefreshMaxDays === 'number' ? d.kgliteTokenRefreshMaxDays : maxDays,
                };
                if (trEl) trEl.checked = this._kgliteTokenRefresh.enabled;
                if (trMinEl) trMinEl.value = this._kgliteTokenRefresh.minDays;
                if (trMaxEl) trMaxEl.value = this._kgliteTokenRefresh.maxDays;
                // 重排状态文字（下次各账号续期时间），不整页刷新以免打断输入
                await this.loadKugouLiteVip();
                showSuccess('已自动保存');
            } while (this._kgliteTokenRefreshDirty);
        } catch (e) {
            showError(`自动保存失败：${e.message}`);
            try { await this.loadKugouLiteVip(); } catch (_) {}
        } finally {
            this._kgliteTokenRefreshSaving = false;
        }
    }

    /** 保存概念版自动领取设置（开始时间 / 账号间隔区间 / 补领阈值 / 开关） */
    async saveKugouLiteAutoClaim(btn) {
        const autoEl = document.getElementById('kglite-auto-claim');
        const hourEl = document.getElementById('kglite-start-hour');
        const gapMinEl = document.getElementById('kglite-gap-min');
        const gapMaxEl = document.getElementById('kglite-gap-max');
        const minEl = document.getElementById('kglite-min-remain');
        const roundsEl = document.getElementById('kglite-rounds');
        const trEl = document.getElementById('kglite-token-refresh');
        const trMinEl = document.getElementById('kglite-refresh-min');
        const trMaxEl = document.getElementById('kglite-refresh-max');
        // 空输入不要当成 0（Number('') === 0），否则清空一下就把间隔拉成 5 秒
        const numOf = (el) => {
            if (!el || String(el.value).trim() === '') return undefined;
            const n = Number(el.value);
            return Number.isFinite(n) ? n : undefined;
        };
        let gapMin = numOf(gapMinEl);
        let gapMax = numOf(gapMaxEl);
        // 最短填得比最长还大，多半是填反了：直接对调比弹错误提示友好
        if (gapMin !== undefined && gapMax !== undefined && gapMin > gapMax) {
            [gapMin, gapMax] = [gapMax, gapMin];
            if (gapMinEl) gapMinEl.value = gapMin;
            if (gapMaxEl) gapMaxEl.value = gapMax;
        }
        if (btn) btn.disabled = true;
        try {
            await this.request('/api/music/accounts/config', {
                method: 'POST',
                body: JSON.stringify({
                    kgliteAutoClaim: autoEl ? autoEl.checked : undefined,
                    kgliteStartHour: hourEl ? Number(hourEl.value) : undefined,
                    kgliteGapMinSeconds: gapMin,
                    kgliteGapMaxSeconds: gapMax,
                    kgliteMinRemainHours: numOf(minEl),
                    kgliteRounds: (() => {
                        const n = numOf(roundsEl);
                        if (n === undefined) return undefined;
                        return Math.min(24, Math.max(1, Math.floor(n)));
                    })(),
                    kgliteTokenRefresh: trEl ? trEl.checked : undefined,
                    kgliteTokenRefreshMinDays: (() => {
                        const n = numOf(trMinEl);
                        if (n === undefined) return undefined;
                        return Math.min(30, Math.max(1, Math.floor(n)));
                    })(),
                    kgliteTokenRefreshMaxDays: (() => {
                        const n = numOf(trMaxEl);
                        if (n === undefined) return undefined;
                        return Math.min(60, Math.max(1, Math.floor(n)));
                    })()
                })
            });
            // 服务端已经重排定时器，这里重新读一次拿「下一轮」时间
            await this.loadKugouLiteVip();
            showSuccess('已保存，定时任务按新设置执行');
        } catch (e) {
            showError(`保存失败：${e.message}`);
        } finally {
            if (btn) btn.disabled = false;
        }
    }

    /**
     * 展开/收起手机号登录面板
     * @param {string} mode 传 'append' 时，登录成功后追加为新账号
     */
    editMusicAccountSms(platform, mode) {
        const box = document.getElementById(`music-acc-sms-${platform}`);
        if (!box) return;
        const willShow = box.style.display === 'none';
        document.querySelectorAll('.music-acc-editor').forEach(el => { el.style.display = 'none'; });
        document.querySelectorAll('.music-acc-item').forEach(el => el.classList.remove('is-editing'));
        box.style.display = willShow ? 'block' : 'none';
        if (willShow) {
            // 已有账号 → 新登录的号追加进去；没有账号 → 清掉标记，走默认「覆盖主账号」
            if (mode === 'append') box.dataset.append = '1';
            box.closest('.music-acc-item')?.classList.add('is-editing');
            box.querySelector('input')?.focus();
            // 需要图形码的平台（咪咕）展开就顺手取一张，省得用户再点一次
            if (box.dataset.captcha === '1') this.reloadMusicAccountCaptcha(platform, true);
        }
    }

    /**
     * 取一张图形验证码（咪咕这类每次发短信前都要答一道算术题）
     * @param {boolean} silent 静默模式：自动调用失败也只在出错时提示
     */
    async reloadMusicAccountCaptcha(platform, silent) {
        const box = document.getElementById(`music-acc-sms-${platform}`);
        if (!box || box.dataset.captcha !== '1') return;
        const img = document.getElementById(`music-acc-sms-cap-img-${platform}`);
        const input = document.getElementById(`music-acc-sms-cap-${platform}`);
        try {
            const res = await this.request('/api/music/accounts/sms/captcha', {
                method: 'POST',
                body: JSON.stringify({ platform, append: box.dataset.append === '1' })
            });
            const d = res?.data || {};
            if (!d.ok) throw new Error(d.message || '图形验证码获取失败');
            // 会话（公钥 + cookie jar）在取码时就建好了，发码和校验都靠它
            box.dataset.session = d.sessionId || '';
            if (input) input.value = '';
            if (img && d.image) { img.src = d.image; img.style.display = 'block'; }
            if (!silent) showSuccess(d.message || '图形验证码已刷新');
        } catch (e) {
            showError(`图形验证码获取失败：${e.message}`);
        }
    }

    /** 发短信验证码 */
    async sendMusicAccountSms(platform) {
        const mobileEl = document.getElementById(`music-acc-sms-mobile-${platform}`);
        const mobile = String(mobileEl?.value || '').replace(/\D/g, '');
        if (!/^1\d{10}$/.test(mobile)) {
            showError('请输入 11 位手机号');
            return;
        }
        const box0 = document.getElementById(`music-acc-sms-${platform}`);
        const needCaptcha = box0?.dataset.captcha === '1';
        const captchaEl = document.getElementById(`music-acc-sms-cap-${platform}`);
        const captcha = String(captchaEl?.value || '').trim();
        if (needCaptcha && !captcha) {
            showError('请先填图形验证码');
            return;
        }
        try {
            const res = await this.request('/api/music/accounts/sms/send', {
                method: 'POST',
                body: JSON.stringify({
                    platform,
                    mobile,
                    append: box0?.dataset.append === '1',
                    captcha: needCaptcha ? captcha : undefined,
                    session: needCaptcha ? (box0?.dataset.session || '') : undefined
                })
            });
            const d = res?.data || {};
            if (!d.ok) throw new Error(d.message || '发送失败');
            // 会话 id 挂到面板上，提交验证码时带回去（服务端靠它复用同一套设备标识）
            const box = document.getElementById(`music-acc-sms-${platform}`);
            if (box) box.dataset.session = d.sessionId || '';
            showSuccess('验证码已发送，请查看手机短信');
        } catch (e) {
            showError(`发送失败：${e.message}`);
            // 图形码一次性，失败就换一张，否则用户拿着作废的图反复试
            if (needCaptcha) this.reloadMusicAccountCaptcha(platform, true);
        }
    }

    /** 提交验证码完成登录 */
    async submitMusicAccountSms(platform) {
        const box = document.getElementById(`music-acc-sms-${platform}`);
        const session = box?.dataset.session || '';
        const code = String(document.getElementById(`music-acc-sms-code-${platform}`)?.value || '').replace(/\D/g, '');
        if (!session) { showError('请先点「发送验证码」'); return; }
        if (code.length < 4) { showError('请输入短信里的验证码'); return; }
        try {
            const res = await this.request('/api/music/accounts/sms/login', {
                method: 'POST',
                body: JSON.stringify({ session, code })
            });
            const d = res?.data || {};
            if (!d.ok) throw new Error(d.message || '登录失败');
            // 登录结果区分「更新已有账号 / 新增备号 / 覆盖主账号」，服务端 message 已写清
            // （同号再登会原地更新，不会多出一条备号），这里必须原样转给用户
            if (d.action === 'created') {
                showSuccess(d.message || '已添加为新账号（冷备）');
                this._expandBackupFold(platform);
            } else {
                if (d.message) showSuccess(d.message);
                else showSuccess('登录成功，凭据已加密保存');
                if (d.action === 'updated') showInfo('这份登录属于已有账号，已原地更新那一条，没有新建备号');
            }
            if (box) { box.style.display = 'none'; box.dataset.session = ''; }
            await this.refreshMusicAccounts();
            await this.verifyMusicAccount(platform, true);
        } catch (e) {
            showError(`登录失败：${e.message}`);
        }
    }

    /**
     * 展开 / 收起 Cookie 编辑框
     * @param {string} mode 传 'append' 时，保存后追加为新账号（多账号平台的「添加账号」）
     */
    editMusicAccount(platform, mode) {
        const box = document.getElementById(`music-acc-editor-${platform}`);
        if (!box) return;
        const willShow = box.style.display === 'none';
        // 同时只展开一个编辑框，避免页面上堆好几个大文本框
        document.querySelectorAll('.music-acc-editor').forEach(el => { el.style.display = 'none'; });
        // 编辑框展开时让这张卡片横跨整行，否则窄卡片里粘贴长 Cookie 几乎没法看
        document.querySelectorAll('.music-acc-item').forEach(el => el.classList.remove('is-editing'));
        box.style.display = willShow ? 'block' : 'none';
        box.dataset.append = (willShow && mode === 'append') ? '1' : '';
        if (willShow) {
            const item = box.closest('.music-acc-item');
            if (item) {
                item.classList.add('is-editing');
                // 卡片级追加标记：让同卡片上的扫码按钮也按「追加新账号」处理
                if (box.dataset.append === '1') item.dataset.append = '1';
                else delete item.dataset.append;
            }
            const tip = box.querySelector('.music-acc-editor-tip');
            if (tip) {
                tip.dataset.base = tip.dataset.base || tip.innerHTML;
                tip.innerHTML = box.dataset.append === '1'
                    ? '当前是「添加账号」模式：保存后会作为新账号追加，不会覆盖已有的号。'
                    : tip.dataset.base;
            }
            box.querySelector('textarea')?.focus();
        }
    }

    async saveMusicAccount(platform) {
        const box = document.getElementById(`music-acc-editor-${platform}`);
        const cookie = box?.querySelector('textarea')?.value || '';
        const labelEl = box?.querySelector('.music-acc-label-input');
        const label = labelEl ? labelEl.value.trim() : '';
        if (!cookie.trim()) {
            showError('请先粘贴 Cookie 内容，或导入 cookie.txt 文件');
            return;
        }
        try {
            // 服务端会把 Cookie 头 / cURL / Netscape 文件 / JSON 统一归一化，
            // 并把「认出了什么、缺什么」回传，这样填错格式当场就能看见
            const res = await this.request('/api/music/accounts', {
                method: 'POST',
                body: JSON.stringify({
                    platform,
                    cookie,
                    append: box?.dataset.append === '1',
                    // 备注名只在填写了才传：空串会把已有备注清掉
                    label: label || undefined
                })
            });
            const warnings = Array.isArray(res?.warnings) ? res.warnings : [];
            const summary = res?.formatText
                ? `已保存：识别为${res.formatText}，共 ${res.count} 个 Cookie`
                : '已保存（Cookie 加密存储，不会写入配置文件）';

            // 服务端会区分三种落库结果（更新已有 / 新增冷备 / 覆盖主账号），并把命中哪一条
            // 写进 message。以前这里只在 created 时说「已作为新账号追加」，同号被原地更新时
            // 只显示一句「已加密存储」—— 用户点「＋ 添加备号」粘完 Cookie，看到保存成功
            // 却找不到新行，就是这个提示没说出来（2026-12-29 咪咕实测踩到）。
            const action = res?.action || '';
            const appended = res?.created === true && action !== 'replaced';
            if (res?.message) {
                if (warnings.length) showInfo(`${res.message}。注意：${warnings.join('；')}`);
                else if (appended) showSuccess(res.message);
                else showInfo(res.message);
            } else if (warnings.length) {
                showInfo(`${summary}。注意：${warnings.join('；')}`);
            } else if (appended) {
                showSuccess(`${summary}，已作为新账号追加（当前共 ${res.total || 1} 个）`);
            } else {
                showSuccess(`${summary}，已加密存储`);
            }

            box.style.display = 'none';
            box.dataset.append = '';
            if (labelEl) labelEl.value = '';
            // 新增了备号就顺手把「备号（N）」折叠条展开，否则新号藏在默认收起的折叠里
            // 看不见，等于「加了没显示」。
            if (appended) this._expandBackupFold(platform);
            await this.refreshMusicAccounts();

            // 解析干净就顺手验一次，省得用户还要再点一脚
            if (!warnings.length) await this.verifyMusicAccount(platform, true, res?.itemId);
        } catch (e) {
            showError(`保存失败：${e.message}`);
        }
    }

    // ============================================================
    // zues-ting 网关连接：有声书来源，管理员统一配置（密码加密不回显）
    // ============================================================

    /** 读取脱敏配置回填表单；密码不回填。source=env 时在提示里说明来自环境变量。 */
    async refreshTingGateway() {
        const statusEl = document.getElementById('ting-gateway-status');
        const hintEl = document.getElementById('ting-gw-hint');
        try {
            const res = await this.request('/api/admin/gateway-config');
            const d = (res && res.data) || {};
            const set = (id, v) => { const el = document.getElementById(id); if (el) el.value = v || ''; };
            set('ting-gw-url', d.url);
            set('ting-gw-user', d.user);
            const pw = document.getElementById('ting-gw-password');
            if (pw) { pw.value = ''; pw.placeholder = d.hasPassword ? '已加密保存，留空=不修改' : '请输入密码'; }
            // 状态灯
            const st = d.status;
            if (statusEl) {
                if (st && st.ok) {
                    statusEl.className = 'gw-status gw-ok';
                    statusEl.textContent = `● 已连接${st.sources ? `（${st.sources} 个来源）` : ''}`;
                } else if (st && !st.ok) {
                    statusEl.className = 'gw-status gw-bad';
                    statusEl.textContent = '● 连接异常';
                } else {
                    statusEl.className = 'gw-status';
                    statusEl.textContent = d.configured ? '● 已配置' : '○ 未配置';
                }
            }
            if (hintEl) {
                const src = d.source === 'env'
                    ? '当前地址来自容器环境变量；在上方保存后即以这里的值为准。'
                    : (d.source === 'none' ? '尚未配置；留空地址则回退到容器环境变量。' : '保存到本机并加密存储，重启容器后依然生效。');
                hintEl.textContent = '密码加密存储、不明文回显；留空表示不修改。' + src;
            }
            const resultEl = document.getElementById('ting-gw-test-result');
            if (resultEl && st) resultEl.textContent = st.ok ? `✓ 上次测试：${st.message}${st.sources ? `（${st.sources} 个来源）` : ''}` : `✗ 上次测试：${st.message}`;
        } catch (e) {
            if (statusEl) { statusEl.className = 'gw-status gw-bad'; statusEl.textContent = '● 读取失败'; }
        }
    }

    /** 保存配置（密码留空=沿用）+ 立即测试连接 */
    async saveTingGateway() {
        const g = (id) => (document.getElementById(id)?.value || '').trim();
        const url = g('ting-gw-url');
        const user = g('ting-gw-user');
        const password = g('ting-gw-password');
        const resultEl = document.getElementById('ting-gw-test-result');
        if (resultEl) resultEl.textContent = '正在保存并测试…';
        try {
            const res = await this.request('/api/admin/gateway-config', {
                method: 'POST',
                body: JSON.stringify({ url, user, password: password || undefined }),
            });
            const d = (res && res.data) || {};
            const st = d.status || {};
            if (resultEl) resultEl.textContent = st.ok
                ? `✓ 已保存，连接正常${st.sources ? `（${st.sources} 个来源）` : ''}`
                : `已保存，但测试失败：${st.message || '未知原因'}`;
            showSuccess(st.ok ? '网关配置已保存，连接正常' : '网关配置已保存，但连接异常，请检查地址/账号');
            // 回填：密码框清空，避免明文滞留
            const pw = document.getElementById('ting-gw-password');
            if (pw) pw.value = '';
            if (d.hasPassword && pw) pw.placeholder = '已加密保存，留空=不修改';
            if (document.getElementById('ting-gateway-status')) await this.refreshTingGateway();
        } catch (e) {
            if (resultEl) resultEl.textContent = `保存失败：${e.message}`;
            showError(`保存失败：${e.message}`);
        }
    }

    /** 仅测试当前生效配置（不改动数据） */
    async testTingGateway() {
        const resultEl = document.getElementById('ting-gw-test-result');
        if (resultEl) resultEl.textContent = '正在测试…';
        try {
            const res = await this.request('/api/admin/gateway-config/test', { method: 'POST' });
            if (resultEl) resultEl.textContent = res && res.ok
                ? `✓ 连接正常${res.sources ? `（${res.sources} 个来源）` : ''}`
                : `✗ 连接失败：${(res && res.message) || '未知原因'}`;
            if (res && res.ok) showSuccess(`连接正常${res.sources ? `（${res.sources} 个来源）` : ''}`);
            else showError(`连接失败：${(res && res.message) || '未知原因'}`);
        } catch (e) {
            if (resultEl) resultEl.textContent = `测试失败：${e.message}`;
            showError(`测试失败：${e.message}`);
        }
    }

    // ============================================================
    // Ting Reader NAS：有声书来源，管理员统一配置（加密存密码）
    // ============================================================

    /** 更新底部「连接与书库服务」折叠头上的 NAS 状态胶囊 */
    _updateNasSummaryChip(list) {
        const chip = document.getElementById('conn-nas-summary');
        if (!chip) return;
        const n = Array.isArray(list) ? list.length : 0;
        chip.textContent = n ? `NAS · ${n} 台已配置` : 'NAS · 未配置';
        chip.classList.toggle('muted', n === 0);
    }

    async refreshTingNas() {
        const listEl = document.getElementById('ting-nas-list');
        if (!listEl) return;
        listEl.innerHTML = '<div class="music-acc-loading">正在加载 Ting Reader NAS…</div>';
        try {
            const res = await this.request('/api/music/audiobook/tingreader/nas');
            const list = (res && res.nas) || [];
            this._tingNasCache = list;
            this._updateNasSummaryChip(list);
            if (!list.length) {
                listEl.innerHTML = '<div class="music-acc-loading" style="padding:8px 0;text-align:left;">还没有配置 NAS，点右上角「＋ 添加 NAS」添加第一台。</div>';
                return;
            }
            listEl.innerHTML = list.map((n) => `
                <div class="ting-nas-row">
                    <div class="ting-nas-row-info">
                        <div class="ting-nas-row-name">${this.escapeHtml(n.name || n.id)}</div>
                        <div class="ting-nas-row-meta">
                            ${n.internalUrl ? `内网 ${this.escapeHtml(n.internalUrl)}` : ''}
                            ${n.internalUrl && n.publicUrl ? ' · ' : ''}
                            ${n.publicUrl ? `公网 ${this.escapeHtml(n.publicUrl)}` : ''}
                        </div>
                    </div>
                    <button type="button" class="btn-secondary" onclick="app.testTingNas('${this.escapeHtml(n.id)}')">测试</button>
                    <button type="button" class="btn-secondary" onclick="app.editTingNas('${this.escapeHtml(n.id)}')">编辑</button>
                    <button type="button" class="btn-secondary" style="color:#ef4444;" onclick="app.deleteTingNas('${this.escapeHtml(n.id)}')">删除</button>
                </div>`).join('');
        } catch (e) {
            listEl.innerHTML = `<div class="music-acc-loading">加载失败：${this.escapeHtml(e.message || String(e))}</div>`;
        }
    }

    /** 把某条 NAS 回填到表单进入编辑态（密码不回填，留空=沿用旧密码）；自动展开表单与所在面板 */
    async editTingNas(id) {
        let list = this._tingNasCache || [];
        if (!list.length) {
            try {
                const res = await this.request('/api/music/audiobook/tingreader/nas');
                list = (res && res.nas) || [];
                this._tingNasCache = list;
            } catch (e) { showError(`读取失败：${e.message}`); return; }
        }
        const n = list.find((x) => String(x.id) === String(id));
        if (!n) { showError('未找到这台 NAS'); return; }
        const set = (elId, v) => { const el = document.getElementById(elId); if (el) el.value = v || ''; };
        set('ting-nas-name', n.name);
        set('ting-nas-internal', n.internalUrl);
        set('ting-nas-public', n.publicUrl);
        set('ting-nas-username', n.username);
        set('ting-nas-password', ''); // 密码不回显（密文不可反显），留空沿用
        this._tingNasEditing = String(n.id);
        const saveBtn = document.getElementById('ting-nas-save-btn');
        const cancelBtn = document.getElementById('ting-nas-cancel-btn');
        if (saveBtn) saveBtn.textContent = '保存修改';
        if (cancelBtn) cancelBtn.style.display = '';
        const titleEl = document.getElementById('ting-nas-form-title');
        if (titleEl) titleEl.textContent = `编辑 NAS · ${n.name || n.id}`;
        const box = document.getElementById('ting-nas-form-box');
        if (box) box.style.display = '';
        const pwHint = document.getElementById('ting-nas-password');
        if (pwHint) pwHint.placeholder = '留空=沿用原密码，填了则更新';
        this.toggleConnServices(true);
        if (box && box.scrollIntoView) box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        showInfo(`正在编辑「${n.name || n.id}」，密码留空表示不变`);
    }

    cancelTingNasEdit() {
        this._tingNasEditing = '';
        ['ting-nas-name', 'ting-nas-internal', 'ting-nas-public', 'ting-nas-username', 'ting-nas-password'].forEach((id) => {
            const el = document.getElementById(id); if (el) el.value = '';
        });
        const saveBtn = document.getElementById('ting-nas-save-btn');
        const cancelBtn = document.getElementById('ting-nas-cancel-btn');
        if (saveBtn) saveBtn.textContent = '保存 NAS';
        if (cancelBtn) cancelBtn.style.display = 'none';
        const titleEl = document.getElementById('ting-nas-form-title');
        if (titleEl) titleEl.textContent = '添加 NAS 书库';
        const box = document.getElementById('ting-nas-form-box');
        if (box) box.style.display = 'none';
        const pw = document.getElementById('ting-nas-password');
        if (pw) pw.placeholder = '更新时留空=不变';
    }

    async saveTingNas() {
        const g = (id) => (document.getElementById(id)?.value || '').trim();
        const name = g('ting-nas-name');
        const internalUrl = g('ting-nas-internal');
        const publicUrl = g('ting-nas-public');
        const username = g('ting-nas-username');
        const password = g('ting-nas-password');
        if (!internalUrl && !publicUrl) { showError('内网地址和公网地址至少填一个'); return; }
        if (!username) { showError('请填用户名'); return; }
        const editingId = this._tingNasEditing || '';
        if (!password && !editingId) { showError('请填密码'); return; }
        try {
            const res = await this.request('/api/music/audiobook/tingreader/nas', {
                method: 'POST',
                body: JSON.stringify({ id: editingId || undefined, name, internalUrl, publicUrl, username, password: password || undefined }),
            });
            showSuccess('Ting Reader NAS 已保存（密码加密存储）');
            this.cancelTingNasEdit();
            await this.refreshTingNas();
        } catch (e) {
            showError(`保存失败：${e.message}`);
        }
    }

    async deleteTingNas(id) {
        if (!window.confirm('确定删除这台 Ting Reader NAS？')) return;
        try {
            await this.request('/api/music/audiobook/tingreader/nas', {
                method: 'DELETE',
                body: JSON.stringify({ id }),
            });
            showSuccess('已删除');
            if (this._tingNasEditing === String(id)) this.cancelTingNasEdit();
            await this.refreshTingNas();
        } catch (e) {
            showError(`删除失败：${e.message}`);
        }
    }

    async testTingNas(id) {
        // 用已保存的其中一条地址+账号做连通测试（不改动数据）
        try {
            const res = await this.request('/api/music/audiobook/tingreader/nas/test', {
                method: 'POST',
                body: JSON.stringify({ id }),
            });
            if (res && res.ok) showSuccess(`连接正常${res.version ? `（v${res.version}）` : ''}：${res.message || ''}`);
            else showError(`连接失败：${(res && res.message) || '未知原因'}`);
        } catch (e) {
            showError(`测试失败：${e.message}`);
        }
    }

    /** 从本地文件读入 Cookie（Netscape cookie.txt / Cookie-Editor JSON 都行） */
    async importMusicAccountFile(platform, inputEl) {
        const file = inputEl?.files && inputEl.files[0];
        if (!file) return;
        if (file.size > 512 * 1024) {
            showError('文件太大（超过 512KB），大概是选错文件了');
            inputEl.value = '';
            return;
        }
        try {
            const text = await file.text();
            if (!text.trim()) {
                showError('文件是空的');
                return;
            }
            const box = document.getElementById(`music-acc-editor-${platform}`);
            const ta = box?.querySelector('textarea');
            if (ta) ta.value = text;
            showInfo(`已读入 ${file.name}（${text.length} 字符），确认无误后点「保存」`);
        } catch (e) {
            showError(`读取文件失败：${e.message}`);
        } finally {
            inputEl.value = '';
        }
    }

    /** 下载浏览器扩展包（服务端按当前源码现打 zip） */
    async downloadCookieExtension() {
        try {
            const resp = await fetch(`${API_BASE}/api/music/accounts/extension.zip`, {
                headers: { 'X-Frontend-Auth': this.password }
            });
            if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
            const blob = await resp.blob();
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = 'lx-cookie-sync.zip';
            document.body.appendChild(a);
            a.click();
            a.remove();
            // 交还内存，避免连续点几次后累积
            setTimeout(() => URL.revokeObjectURL(url), 4000);
            showSuccess('扩展包已下载：解压后在 chrome://extensions 打开「开发者模式」加载');
        } catch (e) {
            showError(`下载失败：${e.message}`);
        }
    }

    async clearMusicAccount(platform) {
        // 2026-10-30 事故教训：清除确认里不写平台名，误点相邻卡片会把别的平台账号全删掉。
        // 确认弹窗必须点名「即将清除哪个平台」，让误点在确认一步就暴露出来。
        const platName = (this._lastMusicAccounts?.accounts || []).find(x => x.id === platform)?.name || platform
        const ok = await (window.showConfirm
            ? window.showConfirm(`确认清除「${platName}」`, `即将删除「${platName}」的全部账号（含备注名），清除后无法再用该账号取链，需要重新登录或填写 Cookie。确认继续？`)
            : Promise.resolve(window.confirm(`确认清除「${platName}」的全部账号 Cookie？`)));
        if (!ok) return;
        try {
            await this.request('/api/music/accounts', {
                method: 'DELETE',
                body: JSON.stringify({ platform })
            });
            showSuccess('已清除');
            await this.refreshMusicAccounts();
        } catch (e) {
            showError(`清除失败：${e.message}`);
        }
    }

    /**
     * 验证账号
     * @param {boolean} silent 保存后自动触发时为 true —— 只在列表上体现结果，不再弹一个 toast
     * @param {string} itemId 指定账号（多账号平台）；省略时验证主账号
     */
    async verifyMusicAccount(platform, silent = false, itemId) {
        if (!silent) showInfo('正在验证，请稍候…');
        try {
            const res = await this.request('/api/music/accounts/verify', {
                method: 'POST',
                body: JSON.stringify(itemId ? { platform, itemId } : { platform })
            });
            const info = (res && res.data) || {};
            if (!silent) {
                if (info.ok) {
                    showSuccess(info.isVip === true
                        ? '验证通过：账号有效且为会员'
                        : info.isVip === false
                            ? `验证通过：账号有效，但没检测到会员权益（${info.message || '以实际音质为准'}）`
                            : `验证通过：${info.message || '账号有效'}`);
                } else {
                    showError(`验证未通过：${info.message || '未知原因'}`);
                }
            }
            await this.refreshMusicAccounts();
        } catch (e) {
            if (!silent) showError(`验证失败：${e.message}`);
        }
    }

    /**
     * 一键复查全部平台账号。
     *
     * 服务端现在是「后台异步执行 + 立刻返回」：手动巡检的账号间隔已放宽到 5~60 秒随机
     * （防止平台风控把连续请求识别成脚本），一轮十几个号要几分钟，挂在 HTTP 请求上等
     * 必然被浏览器或反代先掐断。这里改成提交后轮询，直到 running 变 false 再报结果。
     */
    async checkAllMusicAccounts() {
        showInfo('已提交巡检，正在后台逐个复查（每个账号间隔 5~60 秒，可能需要几分钟）…');
        try {
            const res = await this.request('/api/music/accounts/check', { method: 'POST' });
            const d = (res && res.data) || {};
            if (!d.running) {
                showInfo(d.message || '巡检未开始');
                return;
            }
            await this.refreshMusicAccounts();
            // 轮询：每 5 秒看一次是否还在跑（上限 15 分钟，超时就放手，服务端仍会跑完）
            const startedAt = Date.now();
            while (Date.now() - startedAt < 15 * 60 * 1000) {
                await new Promise(r => setTimeout(r, 5000));
                let checking = false;
                try {
                    const cur = await this.request('/api/music/accounts');
                    checking = !!(cur && cur.data && cur.data.checking);
                } catch (e) {
                    // 单次查询失败不影响巡检本身，下一轮再试
                    checking = true;
                }
                if (!checking) break;
            }
            const done = await this.request('/api/music/accounts');
            const health = (done && done.data && done.data.health) || {};
            if (health.expired) {
                showError(`有 ${health.expired} 个账号已失效${health.expiredNames && health.expiredNames.length ? '：' + health.expiredNames.join('、') : ''}，请重新登录或更新 Cookie`);
            } else if (health.structural) {
                showInfo(`复查完成：${health.configured || 0} 个账号中 ${health.structural} 个待确认（登录态未能确认，多为 Cookie 已失效）`);
            } else {
                showSuccess(`复查完成：${health.configured || 0} 个账号均正常`);
            }
            await this.refreshMusicAccounts();
        } catch (e) {
            showError(`复查失败：${e.message || e}`);
        }
    }

    async saveMusicAccountConfig() {
        try {
            const enabledEl = document.getElementById('music-acc-enabled');
            const priorityEl = document.getElementById('music-acc-priority');
            const timeoutEl = document.getElementById('music-acc-timeout');
            await this.request('/api/music/accounts/config', {
                method: 'POST',
                body: JSON.stringify({
                    enabled: enabledEl ? enabledEl.checked : undefined,
                    priority: priorityEl ? priorityEl.checked : undefined,
                    timeoutMs: timeoutEl ? Number(timeoutEl.value) : undefined
                })
            });
            return true;
        } catch (e) {
            showError(`保存账号设置失败：${e.message}`);
            return false;
        }
    }

    /**
     * 使用权限：渲染「哪些用户可以走平台账号取链」的勾选表。
     * 游客固定显示（值 _open），已注册用户从 /api/users 拉取。
     * 一个都不勾 = 所有人可用（后端按空名单处理）。
     */
    async renderMusicAccountPerms(allowedUsers) {
        const box = document.getElementById('music-acc-perm-list');
        if (!box) return;
        const allowed = new Set(Array.isArray(allowedUsers) ? allowedUsers : []);
        let users = [];
        try {
            const list = await this.request('/api/users');
            users = (Array.isArray(list) ? list : []).map(u => u.name).filter(Boolean);
        } catch (e) { /* 拉不到用户列表也照常渲染游客 */ }
        // 游客排最前，其余按名字排序去重
        const names = ['_open', ...users.filter(n => n !== '_open').sort((a, b) => a.localeCompare(b, 'zh'))];
        const label = n => n === '_open' ? '游客（未登录）' : n;
        box.innerHTML = names.map(n => `
            <label style="display: inline-flex; align-items: center; gap: 5px; cursor: pointer; font-size: 13px;">
                <input type="checkbox" class="music-acc-perm-user" value="${this.escapeHtml(n)}"
                    ${allowed.has(n) ? 'checked' : ''}>
                <span>${this.escapeHtml(label(n))}</span>
            </label>`).join('')
            + '<span style="opacity: .7;">← 勾选后保存生效</span>';
    }

    /** 保存使用权限名单（空名单 = 所有人可用） */
    async saveMusicAccountPerms() {
        const hintEl = document.getElementById('music-acc-perm-hint');
        try {
            const checked = [...document.querySelectorAll('#music-acc-perm-list input.music-acc-perm-user:checked')]
                .map(el => el.value);
            const res = await this.request('/api/music/accounts/config', {
                method: 'POST',
                body: JSON.stringify({ allowedUsers: checked })
            });
            const saved = (res && res.data && res.data.allowedUsers) || [];
            if (hintEl) {
                hintEl.textContent = saved.length
                    ? `已保存：仅 ${saved.length} 个用户可用账号取链，其余用户只用公开音源`
                    : '已保存：名单为空 = 所有用户（含游客）都可用账号';
            }
            this.toast && this.toast(checked.length ? `权限已保存（${checked.length} 个用户可用账号）` : '权限已保存（所有人可用）');
        } catch (e) {
            if (hintEl) hintEl.textContent = `保存失败：${e.message || e}`;
            showError(`保存使用权限失败：${e.message || e}`);
        }
    }

    /** 打开抓取引导。引导文案由后端平台定义下发，这里只负责展示。 */
    async openMusicAccountGuide(platform) {
        try {
            // 引导文案由后端平台定义下发（前端不内置平台清单，避免两处维护）
            if (!this.musicAccountGuides) this.musicAccountGuides = {};
            if (!this.musicAccountGuides[platform]) {
                const guide = await this.request(`/api/music/accounts/guide?platform=${encodeURIComponent(platform)}`);
                this.musicAccountGuides[platform] = (guide && guide.data) || null;
            }
            const g = this.musicAccountGuides[platform];
            const modal = document.getElementById('music-acc-guide-modal');
            const titleEl = document.getElementById('music-acc-guide-title');
            const domainEl = document.getElementById('music-acc-guide-domain');
            const stepsEl = document.getElementById('music-acc-guide-steps');
            const benefitEl = document.getElementById('music-acc-guide-benefit');
            if (!modal) return;
            if (titleEl) titleEl.textContent = `如何获取 ${g?.name || platform} 的 Cookie`;
            if (domainEl) domainEl.textContent = g?.cookieDomain || '-';
            if (stepsEl) stepsEl.innerHTML = (g?.guide || []).map(s => `<li>${this.escapeHtml(s)}</li>`).join('');
            if (benefitEl) benefitEl.textContent = g?.benefit || '';
            modal.style.display = 'flex';
        } catch (e) {
            showError(`获取引导失败：${e.message}`);
        }
    }

    closeMusicAccountGuide() {
        const modal = document.getElementById('music-acc-guide-modal');
        if (modal) modal.style.display = 'none';
    }

    // ============================================================
    // 平台账号 · 扫码登录
    // 二维码由后端生成（QQ 还要绑 cookie 会话），前端只负责展示 + 轮询。
    // 会话 id 是一次性的，关掉弹窗立刻通知后端释放，不在浏览器留任何登录材料。
    // ============================================================

    _qrState() {
        if (!this.musicAccountQR) {
            this.musicAccountQR = { platform: '', driver: '', append: false, session: '', timer: 0, fails: 0, settled: false, intervalMs: 2200 };
        }
        return this.musicAccountQR;
    }

    _qrEl(id) {
        return document.getElementById(id);
    }

    _setQRStatus(text, cls) {
        const el = this._qrEl('music-acc-qr-status');
        if (!el) return;
        el.textContent = text || '';
        el.className = `music-acc-qr-status${cls ? ' ' + cls : ''}`;
    }

    _clearQRPoll() {
        const st = this._qrState();
        if (st.timer) {
            window.clearInterval(st.timer);
            st.timer = 0;
        }
    }

    _closeQRSession(session) {
        if (!session) return;
        // 失败无所谓：后端会话本来就会在 15 分钟内自动回收
        this.request('/api/music/accounts/qr/close', {
            method: 'POST',
            body: JSON.stringify({ session })
        }).catch(() => { });
    }

    async startMusicAccountQR(platform, driver, mode) {
        const st = this._qrState();
        this._clearQRPoll();
        if (st.session) this._closeQRSession(st.session);
        st.platform = platform;
        st.driver = driver || '';
        // 追加语义只在用户显式进入「添加账号」模式时生效（卡片上打了 data-append 标记），
        // 否则扫码一律按「更新主账号」处理 —— 否则重登一次就会多出一个不参与取链的冷备号。
        const card = document.querySelector(`.music-acc-item[data-platform="${platform}"]`);
        st.append = mode === 'append' || card?.dataset.append === '1';
        st.session = '';
        st.fails = 0;
        st.settled = false;

        const modal = this._qrEl('music-acc-qr-modal');
        const img = this._qrEl('music-acc-qr-image');
        const loading = this._qrEl('music-acc-qr-loading');
        const mask = this._qrEl('music-acc-qr-mask');
        const hintEl = this._qrEl('music-acc-qr-hint');
        if (modal) modal.style.display = 'flex';
        if (img) {
            img.style.display = 'none';
            img.removeAttribute('src');
        }
        if (mask) mask.style.display = 'none';
        if (hintEl) hintEl.textContent = '';
        if (loading) {
            loading.style.display = 'block';
            loading.textContent = '正在获取二维码…';
        }
        this._setQRStatus('正在获取二维码…', '');

        try {
            const res = await this.request('/api/music/accounts/qr/start', {
                method: 'POST',
                body: JSON.stringify({ platform, driver, append: !!st.append })
            });
            const data = (res && res.data) || {};
            st.session = data.sessionId || '';
            st.intervalMs = data.pollIntervalMs || 2200;
            if (!st.session) throw new Error('后端未返回扫码会话');

            if (img && data.image) {
                img.src = data.image;
                img.style.display = 'block';
            }
            if (loading) loading.style.display = 'none';
            if (hintEl) hintEl.textContent = data.hint || '';
            this._setQRStatus('等待扫码', '');

            st.timer = window.setInterval(() => this.pollMusicAccountQR(), st.intervalMs);
            this.pollMusicAccountQR();
        } catch (e) {
            if (loading) {
                loading.style.display = 'block';
                loading.textContent = '二维码获取失败';
            }
            this._setQRStatus(e.message || '二维码获取失败', 'is-err');
        }
    }

    async pollMusicAccountQR() {
        const st = this._qrState();
        if (!st.session || st.settled) return;
        try {
            const res = await this.request(`/api/music/accounts/qr/poll?session=${encodeURIComponent(st.session)}`);
            const data = (res && res.data) || {};
            st.fails = 0;
            const status = data.status;
            if (status === 'waiting') {
                this._setQRStatus(data.message || '等待扫码', '');
                return;
            }
            if (status === 'scanned') {
                this._setQRStatus(data.message || '已扫码，请在手机上确认登录', 'is-warn');
                return;
            }
            if (status === 'success') {
                this._onQRLoginSuccess(data);
                return;
            }
            if (status === 'expired') {
                this._onQRLoginFail('二维码已失效', data.message || '请点击「刷新二维码」重试');
                return;
            }
            this._onQRLoginFail('登录失败', data.message || '请点击「刷新二维码」重试');
        } catch (e) {
            st.fails += 1;
            // 单次网络抖动不算失败，连续几次才收手，否则弱网下二维码会没完没了地重来
            if (st.fails >= 5) {
                this._onQRLoginFail('登录状态获取中断', e.message || '网络异常，请刷新二维码');
            }
        }
    }

    _onQRLoginSuccess(data) {
        const st = this._qrState();
        st.settled = true;
        this._clearQRPoll();
        const platform = st.platform;
        st.session = '';

        const mask = this._qrEl('music-acc-qr-mask');
        const maskText = this._qrEl('music-acc-qr-mask-text');
        if (mask) {
            mask.style.display = 'flex';
            if (maskText) maskText.textContent = '✓ 登录成功';
        }
        // 后端会区分「更新已有账号 / 新增冷备 / 覆盖主账号」，这句提示是用户唯一能看到区别的地方，
        // 所以除了弹窗里显示，也弹一个 toast —— 弹窗 1.2 秒后就关了，容易错过。
        const msg = data.message || '登录成功，账号已保存';
        this._setQRStatus(msg, 'is-ok');
        if (typeof showSuccess === 'function') showSuccess(msg);

        window.setTimeout(() => {
            const modal = this._qrEl('music-acc-qr-modal');
            if (modal) modal.style.display = 'none';
        }, 1200);

        this.refreshMusicAccounts();
        // 扫码登录追加出了新备号：同样把备号折叠条展开，否则新号藏在收起区里看不见
        if (data.action === 'created') this._expandBackupFold(platform);
        this._autoVerifyAfterQR(platform);
    }

    _onQRLoginFail(title, message) {
        const st = this._qrState();
        st.settled = true;
        this._clearQRPoll();
        const mask = this._qrEl('music-acc-qr-mask');
        const maskText = this._qrEl('music-acc-qr-mask-text');
        if (mask) {
            mask.style.display = 'flex';
            if (maskText) maskText.textContent = title;
        }
        this._setQRStatus(message, 'is-err');
    }

    /** 扫码成功后顺带做一次在线校验，让列表直接显示「会员 / 已登录」而不是「已配置」 */
    async _autoVerifyAfterQR(platform) {
        try {
            await this.request('/api/music/accounts/verify', {
                method: 'POST',
                body: JSON.stringify({ platform })
            });
        } catch { /* 校验失败不影响登录结果，列表会显示校验未通过 */ }
        this.refreshMusicAccounts();
    }

    refreshMusicAccountQR() {
        const st = this._qrState();
        if (!st.platform) return;
        this.startMusicAccountQR(st.platform, st.driver, st.append ? 'append' : '');
    }

    closeMusicAccountQR() {
        const st = this._qrState();
        this._clearQRPoll();
        if (st.session) this._closeQRSession(st.session);
        st.session = '';
        st.settled = true;
        const modal = this._qrEl('music-acc-qr-modal');
        if (modal) modal.style.display = 'none';
    }
}

// 监听点击外部关闭下拉菜单
document.addEventListener('click', (e) => {
    if (!e.target.closest('.custom-user-selector')) {
        document.querySelectorAll('.selector-dropdown').forEach(d => d.classList.add('hidden'));
        document.querySelectorAll('.custom-user-selector').forEach(s => s.classList.remove('open'));
    }
});

// 初始化应用
const app = new App();
