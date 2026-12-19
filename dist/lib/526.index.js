import * as __WEBPACK_EXTERNAL_MODULE_buffer__ from "buffer";
import * as __WEBPACK_EXTERNAL_MODULE_node_buffer_75dc2e86__ from "node:buffer";
import * as __WEBPACK_EXTERNAL_MODULE_node_http_b674be28__ from "node:http";
import * as __WEBPACK_EXTERNAL_MODULE_node_https_b78f5be9__ from "node:https";
import * as __WEBPACK_EXTERNAL_MODULE_node_process_8d178d73__ from "node:process";
import * as __WEBPACK_EXTERNAL_MODULE_node_util_1f093676__ from "node:util";
import * as __WEBPACK_EXTERNAL_MODULE_node_zlib_38f1fbfb__ from "node:zlib";
import * as __WEBPACK_EXTERNAL_MODULE_url__ from "url";
export const __webpack_esm_id__ = 526;
export const __webpack_esm_ids__ = [526];
export const __webpack_esm_modules__ = {

/***/ 5080
(__unused_webpack_module, __webpack_exports__, __webpack_require__) {

__webpack_require__.r(__webpack_exports__);
/* harmony export */ __webpack_require__.d(__webpack_exports__, {
/* harmony export */   existsInGitHub: () => (/* binding */ existsInGitHub),
/* harmony export */   restoreFromGitHub: () => (/* binding */ restoreFromGitHub),
/* harmony export */   saveToGitHub: () => (/* binding */ saveToGitHub)
/* harmony export */ });
/* harmony import */ var _actions_cache__WEBPACK_IMPORTED_MODULE_0__ = __webpack_require__(9312);
/* harmony import */ var _utils_inputUtils__WEBPACK_IMPORTED_MODULE_1__ = __webpack_require__(632);
/* harmony import */ var _cacheMode__WEBPACK_IMPORTED_MODULE_2__ = __webpack_require__(8742);
/* harmony import */ var _outcomes__WEBPACK_IMPORTED_MODULE_3__ = __webpack_require__(9570);




/**
 * The error for a run without the GitHub Actions cache service, or undefined when the service is
 * available. Without the service, @actions/cache retries each call for about 10 s and then fails.
 * A save also makes a second archive and leaves a temp directory. So each call checks first.
 */
function unavailable() {
    const problem = (0,_cacheMode__WEBPACK_IMPORTED_MODULE_2__/* .gitHubCacheServiceProblem */ .My)();
    return problem === undefined ? undefined : new _cacheMode__WEBPACK_IMPORTED_MODULE_2__/* .GitHubCacheUnavailableError */ .oH(problem);
}
async function restoreFromGitHub(paths, primaryKey, restoreKeys, lookupOnly, enableCrossOsArchive) {
    const error = unavailable();
    if (error) {
        return { kind: 'error', error };
    }
    try {
        const matchedKey = await _actions_cache__WEBPACK_IMPORTED_MODULE_0__/* .restoreCache */ .P3([...paths], primaryKey, [...restoreKeys], { lookupOnly }, enableCrossOsArchive);
        if (!matchedKey) {
            return { kind: 'miss' };
        }
        return { kind: 'hit', matchedKey, exact: (0,_utils_inputUtils__WEBPACK_IMPORTED_MODULE_1__/* .isExactKeyMatch */ .of)(primaryKey, matchedKey) };
    }
    catch (err) {
        return { kind: 'error', error: (0,_outcomes__WEBPACK_IMPORTED_MODULE_3__/* .toError */ .i)(err) };
    }
}
/**
 * Whether GitHub Actions Cache already holds exactly `key`. A lookup also returns prefix
 * matches, which do not count. It throws a GitHubCacheUnavailableError when the service is not
 * available, so callers can apply strict mode. @actions/cache handles most other service failures
 * itself and reports a miss.
 */
async function existsInGitHub(paths, key, enableCrossOsArchive) {
    const error = unavailable();
    if (error) {
        throw error;
    }
    const matchedKey = await _actions_cache__WEBPACK_IMPORTED_MODULE_0__/* .restoreCache */ .P3([...paths], key, [], { lookupOnly: true }, enableCrossOsArchive);
    return (0,_utils_inputUtils__WEBPACK_IMPORTED_MODULE_1__/* .isExactKeyMatch */ .of)(key, matchedKey);
}
async function saveToGitHub(paths, key, uploadChunkSize, enableCrossOsArchive) {
    const error = unavailable();
    if (error) {
        return { kind: 'error', error };
    }
    try {
        const cacheId = await _actions_cache__WEBPACK_IMPORTED_MODULE_0__/* .saveCache */ .Io([...paths], key, { uploadChunkSize }, enableCrossOsArchive);
        // -1 means @actions/cache did not save and already logged why: another job is creating
        // the entry, the cache mode forbids writes, or it swallowed a service error itself.
        if (cacheId === -1) {
            return {
                kind: 'skipped',
                reason: 'GitHub Actions Cache did not save this key (see the messages above)',
            };
        }
        return { kind: 'saved' };
    }
    catch (err) {
        // @actions/cache throws a ValidationError when the path list is empty. It throws a plain
        // Error, with the same message prefix, when no path exists. Match the prefix for both.
        if (err instanceof Error && err.message.startsWith('Path Validation Error')) {
            return { kind: 'skipped', reason: 'no paths matched' };
        }
        return { kind: 'error', error: (0,_outcomes__WEBPACK_IMPORTED_MODULE_3__/* .toError */ .i)(err) };
    }
}


/***/ },

/***/ 604
(module, __unused_webpack_exports, __webpack_require__) {

var x = (y) => {
	var x = {}; __webpack_require__.d(x, y); return x
} 
var y = (x) => (() => (x))
module.exports = x({ ["Buffer"]: () => (__WEBPACK_EXTERNAL_MODULE_buffer__.Buffer), ["constants"]: () => (__WEBPACK_EXTERNAL_MODULE_buffer__.constants) });

/***/ },

/***/ 1786
(module, __unused_webpack_exports, __webpack_require__) {

var x = (y) => {
	var x = {}; __webpack_require__.d(x, y); return x
} 
var y = (x) => (() => (x))
module.exports = x({ ["default"]: () => (__WEBPACK_EXTERNAL_MODULE_node_buffer_75dc2e86__["default"]) });

/***/ },

/***/ 9316
(module, __unused_webpack_exports, __webpack_require__) {

var x = (y) => {
	var x = {}; __webpack_require__.d(x, y); return x
} 
var y = (x) => (() => (x))
module.exports = x({ ["default"]: () => (__WEBPACK_EXTERNAL_MODULE_node_http_b674be28__["default"]) });

/***/ },

/***/ 965
(module, __unused_webpack_exports, __webpack_require__) {

var x = (y) => {
	var x = {}; __webpack_require__.d(x, y); return x
} 
var y = (x) => (() => (x))
module.exports = x({ ["default"]: () => (__WEBPACK_EXTERNAL_MODULE_node_https_b78f5be9__["default"]) });

/***/ },

/***/ 7721
(module, __unused_webpack_exports, __webpack_require__) {

var x = (y) => {
	var x = {}; __webpack_require__.d(x, y); return x
} 
var y = (x) => (() => (x))
module.exports = x({ ["default"]: () => (__WEBPACK_EXTERNAL_MODULE_node_process_8d178d73__["default"]) });

/***/ },

/***/ 4472
(module, __unused_webpack_exports, __webpack_require__) {

var x = (y) => {
	var x = {}; __webpack_require__.d(x, y); return x
} 
var y = (x) => (() => (x))
module.exports = x({ ["default"]: () => (__WEBPACK_EXTERNAL_MODULE_node_util_1f093676__["default"]), ["inspect"]: () => (__WEBPACK_EXTERNAL_MODULE_node_util_1f093676__.inspect) });

/***/ },

/***/ 5713
(module, __unused_webpack_exports, __webpack_require__) {

var x = (y) => {
	var x = {}; __webpack_require__.d(x, y); return x
} 
var y = (x) => (() => (x))
module.exports = x({ ["default"]: () => (__WEBPACK_EXTERNAL_MODULE_node_zlib_38f1fbfb__["default"]) });

/***/ },

/***/ 6887
(module, __unused_webpack_exports, __webpack_require__) {

var x = (y) => {
	var x = {}; __webpack_require__.d(x, y); return x
} 
var y = (x) => (() => (x))
module.exports = x({ ["URL"]: () => (__WEBPACK_EXTERNAL_MODULE_url__.URL) });

/***/ }

};
