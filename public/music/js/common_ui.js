/**
 * Common UI & Initialization Helpers
 */

(function () {
    // --- Setting Tooltips Mobile Support ---

    /**
     * After a tooltip becomes visible, clamp it so it never overflows the viewport.
     * Applies a corrective margin-left to the .setting-tooltip-content element.
     */
    function clampTooltipPosition(trigger) {
        const tooltip = trigger.querySelector('.setting-tooltip-content');
        if (!tooltip) return;

        // Reset any previous correction first
        tooltip.style.marginLeft = '';

        // Use rAF to ensure the browser has rendered the tooltip at its natural position
        requestAnimationFrame(() => {
            const rect = tooltip.getBoundingClientRect();
            const padding = 8; // min distance from viewport edge (px)
            let correction = 0;

            if (rect.left < padding) {
                // Overflows left edge → push right
                correction = padding - rect.left;
            } else if (rect.right > window.innerWidth - padding) {
                // Overflows right edge → push left
                correction = (window.innerWidth - padding) - rect.right;
            }

            if (correction !== 0) {
                tooltip.style.marginLeft = correction + 'px';
            }
        });
    }

    document.addEventListener('click', function (e) {
        const trigger = e.target.closest('.setting-tooltip-trigger');

        // Close all other tooltips
        document.querySelectorAll('.setting-tooltip-trigger.is-active').forEach(activeTrigger => {
            if (activeTrigger !== trigger) {
                activeTrigger.classList.remove('is-active');
                const t = activeTrigger.querySelector('.setting-tooltip-content');
                if (t) t.style.marginLeft = '';
            }
        });

        if (trigger) {
            // If it's a mobile device (or doesn't support hover)
            if (window.matchMedia('(hover: none)').matches) {
                trigger.classList.toggle('is-active');
                if (trigger.classList.contains('is-active')) {
                    clampTooltipPosition(trigger);
                } else {
                    const t = trigger.querySelector('.setting-tooltip-content');
                    if (t) t.style.marginLeft = '';
                }
                e.stopPropagation();
            }
        }
    });

    // Close tooltip when clicking outside
    document.addEventListener('touchstart', function (e) {
        if (!e.target.closest('.setting-tooltip-trigger')) {
            document.querySelectorAll('.setting-tooltip-trigger.is-active').forEach(trigger => {
                trigger.classList.remove('is-active');
                const t = trigger.querySelector('.setting-tooltip-content');
                if (t) t.style.marginLeft = '';
            });
        }
    }, { passive: true });
})();


/**
 * 跳转至管理后台
 */
function goToAdmin() {
    var adminPath = (window.CONFIG && window.CONFIG['admin.path']) || '/music';
    location.href = adminPath;
}

/**
 * --- Project Agreement Modal Logic ---
 */

/**
 * 检查是否已接受协议，若未接受则展示弹窗
 */
function checkProjectAgreement() {
    console.log('[Agreement] Checking project agreement status...');
    const isAccepted = localStorage.getItem('lx_agreement_accepted');
    const modal = document.getElementById('project-agreement-modal');

    if (isAccepted === 'true') {
        console.log('[Agreement] Status: Already accepted.');
        return;
    }

    if (modal) {
        console.log('[Agreement] Status: Not accepted. Showing modal.');
        // 将 modal 移到 body 直接子元素，防止被祖先 transform/hidden 容器破坏布局
        document.body.appendChild(modal);
        modal.classList.remove('hidden');
        document.body.style.overflow = 'hidden';
    } else {
        console.warn('[Agreement] Modal element not found!');
    }
}

/**
 * 接受协议并关闭弹窗
 */
function acceptProjectAgreement() {
    localStorage.setItem('lx_agreement_accepted', 'true');
    const modal = document.getElementById('project-agreement-modal');
    if (modal) {
        modal.classList.add('opacity-0');
        setTimeout(() => {
            modal.classList.add('hidden');
            document.body.style.overflow = '';
            // 接受后自动跳转到关于界面展示详细协议
            readAgreementInAbout();
        }, 300);
    }
}

/**
 * 在“关于”页面查看详细协议并自动滚动
 */
function readAgreementInAbout() {
    if (typeof switchTab === 'function') {
        switchTab('about');
        setTimeout(() => {
            const aboutContainer = document.getElementById('view-about');
            if (aboutContainer) {
                const agreementHeader = Array.from(aboutContainer.querySelectorAll('h2')).find(h => h.innerText.includes('项目协议'));
                if (agreementHeader) {
                    agreementHeader.scrollIntoView({ behavior: 'smooth' });
                } else {
                    aboutContainer.scrollTo({ top: aboutContainer.scrollHeight, behavior: 'smooth' });
                }
            }
        }, 500);
    }

    // 手机端自动收起侧边栏
    if (window.innerWidth <= 1024 && typeof toggleSidebar === 'function') {
        const sidebar = document.getElementById('main-sidebar');
        if (sidebar && !sidebar.classList.contains('-translate-x-full')) {
            toggleSidebar();
        }
    }
}

// 自动初始化
document.addEventListener('DOMContentLoaded', () => {
    checkProjectAgreement();
});

/**
 * 字符串编辑距离相似度计算 (Levenshtein Distance)
 * @param {string} a 
 * @param {string} b 
 * @returns {number} 0 ~ 1 之间的相似度得分
 */
function calcSimilar(a, b) {
    if (!a || !b) return 0;
    a = String(a).trim().toLowerCase();
    b = String(b).trim().toLowerCase();
    if (a === b) return 1;
    if (a.length > b.length) {
        let t = b;
        b = a;
        a = t;
    }
    const al = a.length;
    const bl = b.length;
    if (bl === 0) return 0;

    let mp = [];
    for (let i = 0; i <= bl; i++) mp[i] = i;

    for (let i = 1; i <= al; i++) {
        const ai = a.charAt(i - 1);
        let lt = mp[0];
        mp[0] = mp[0] + 1;
        for (let j = 1; j <= bl; j++) {
            const tmp = Math.min(mp[j] + 1, mp[j - 1] + 1, lt + (ai === b.charAt(j - 1) ? 0 : 1));
            lt = mp[j];
            mp[j] = tmp;
        }
    }
    return Math.max(0, 1 - (mp[bl] / bl));
}

/**
 * 搜索结果按文本相似度重排序与去重
 * @param {Array} list 原始搜索结果列表
 * @param {string} keyword 搜索关键词
 * @param {boolean} isSong 是否为歌曲搜索 (true: 歌曲, false: 歌单/其他)
 * @returns {Array} 排序并去重后的结果列表
 */
function sortSearchResults(list, keyword, isSong = true) {
    if (!Array.isArray(list) || list.length === 0) return [];
    if (!keyword) return list;

    // 1. 去重 (歌曲基于 id / songmid / hash；歌单基于 id / playListId)
    //    歌单/歌手这类实体卡片：id 只在各自平台内唯一（wy 的 123 和 kw 的 123 是两个歌单），
    //    去重键带上 source，免得不同平台的歌单被当重复项吞掉。
    const seen = new Set();
    const uniqueList = list.filter(item => {
        const rawKey = item.id || item.songmid || item.hash || item.playListId || `${item.name}_${item.singer || item.author || ''}`;
        const key = isSong ? rawKey : `${item.source || ''}_${rawKey}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });

    // 2. 计算匹配相似度并排序
    const kw = keyword.trim().toLowerCase();
    // 本地已有文件（已下载/已缓存）的曲目加权前置：这类曲子播放时零网络请求。
    // 只加 0.4，低于「歌名精确匹配 +0.5 / 包含 +0.2」的组合，所以不会把弱相关结果顶上来。
    const localFirst = !!(window.ServerFileState
        && typeof window.ServerFileState.localFirstEnabled === 'function'
        && window.ServerFileState.localFirstEnabled());
    const hasLocal = localFirst && typeof window.ServerFileState.hasLocal === 'function'
        ? (item) => window.ServerFileState.hasLocal(item)
        : null;

    return uniqueList.map(item => {
        let targetText = '';
        if (isSong) {
            targetText = `${item.name || ''} ${item.singer || item.artist || ''}`;
        } else {
            targetText = `${item.name || ''} ${item.author || item.creator || ''}`;
        }

        let score = calcSimilar(kw, targetText);

        // [有声书/口播降权] 服务端已按内容特征标记 _isAudiobook（专辑名小说词/歌名章节号）。
        // 这里重排时把这类条目压到末尾——减足够大的数，压过所有正向加权（精确匹配+0.5、本地优先+0.4）。
        // 不删除、不改数据，只影响显示顺序，保留用户主动选择收听的权利。
        if (item._isAudiobook) score -= 100;

        // 关键词完全包含或精确匹配加权
        const lowerName = (item.name || '').toLowerCase();
        if (lowerName === kw) {
            score += 0.5;
        } else if (lowerName.includes(kw)) {
            score += 0.2;
        }

        if (hasLocal && hasLocal(item)) score += 0.4;

        return { score, data: item };
    })
    .sort((a, b) => b.score - a.score)
    .map(item => item.data);
}

window.calcSimilar = calcSimilar;
window.sortSearchResults = sortSearchResults;

/**
 * [A4] 公共侧边抽屉互斥与遮罩（移植上游思路，按我们三个抽屉改造）。
 * 抽屉：queue-drawer / cache-drawer / download-drawer。
 * 遮罩元素 #side-drawer-backdrop 在 index.html 中定义。
 */
(function () {
    const IDS = ['queue-drawer', 'cache-drawer', 'download-drawer'];

    function anyOpen() {
        return IDS.some(id => {
            const el = document.getElementById(id);
            return el && !el.classList.contains('translate-x-full');
        });
    }

    function closeOne(id) {
        const el = document.getElementById(id);
        if (!el || el.classList.contains('translate-x-full')) return;
        el.classList.add('translate-x-full');
        if (id === 'cache-drawer') {
            document.body.style.overflow = '';
            if (typeof window.exitCacheBatchMode === 'function') window.exitCacheBatchMode();
        }
    }

    window.closeSideDrawers = function (exceptId) {
        IDS.forEach(id => { if (id !== exceptId) closeOne(id); });
        if (typeof window.updateSideDrawerBackdrop === 'function') window.updateSideDrawerBackdrop();
    };

    window.updateSideDrawerBackdrop = function () {
        const backdrop = document.getElementById('side-drawer-backdrop');
        if (backdrop) {
            const open = anyOpen();
            backdrop.classList.toggle('hidden', !open);
            backdrop.classList.toggle('opacity-0', !open);
            backdrop.classList.toggle('opacity-100', open);
        }
        IDS.forEach(id => {
            const el = document.getElementById(id);
            if (!el) return;
            const isOpen = !el.classList.contains('translate-x-full');
            if (isOpen) { el.removeAttribute('inert'); el.setAttribute('aria-hidden', 'false'); }
            else { el.setAttribute('inert', ''); el.setAttribute('aria-hidden', 'true'); }
        });
    };

    document.addEventListener('DOMContentLoaded', () => {
        const backdrop = document.getElementById('side-drawer-backdrop');
        if (backdrop) backdrop.addEventListener('click', () => window.closeSideDrawers());
        document.addEventListener('keydown', e => {
            if (e.key === 'Escape' && anyOpen()) window.closeSideDrawers();
        });
        window.updateSideDrawerBackdrop();
    });
})();

