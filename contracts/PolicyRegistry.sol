// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @title PolicyRegistry — the on-chain form of a user's natural-language mandate.
/// @notice Stores the structured trading policy for one agent executor. The owner
///         (the user) sets the policy; only the registered executor may record
///         realized losses and read the policy for enforcement.
contract PolicyRegistry {
    struct Policy {
        uint256 maxTradeBps;        // max size of a single trade, bps of the executor's relevant balance
        uint256 maxPositionBps;     // max open position, bps of total balance (valued in tokenB)
        uint256 dailyLossLimitBps;  // max realized loss per day, bps of total balance (valued in tokenB)
        uint256 stopLossBps;        // stop-loss distance from entry price, bps
        bool tradingEnabled;        // master switch from the mandate
    }

    address public owner;
    address public executor;
    Policy public policy;

    // Daily realized-loss tracking. `currentDay` is block.timestamp / 1 days.
    uint256 public currentDay;
    uint256 public realizedLossToday; // in tokenB units (quote token)

    event PolicyUpdated(
        uint256 maxTradeBps,
        uint256 maxPositionBps,
        uint256 dailyLossLimitBps,
        uint256 stopLossBps,
        bool tradingEnabled
    );
    event ExecutorRegistered(address indexed executor);
    event LossRecorded(uint256 day, uint256 lossAmount, uint256 realizedLossToday);

    modifier onlyOwner() {
        require(msg.sender == owner, "not owner");
        _;
    }

    modifier onlyExecutor() {
        require(msg.sender == executor, "not executor");
        _;
    }

    constructor() {
        owner = msg.sender;
        currentDay = block.timestamp / 1 days;
    }

    function registerExecutor(address _executor) external onlyOwner {
        require(_executor != address(0), "zero executor");
        executor = _executor;
        emit ExecutorRegistered(_executor);
    }

    function setPolicy(
        uint256 _maxTradeBps,
        uint256 _maxPositionBps,
        uint256 _dailyLossLimitBps,
        uint256 _stopLossBps,
        bool _tradingEnabled
    ) external onlyOwner {
        require(_maxTradeBps <= 10000, "maxTradeBps > 100%");
        require(_maxPositionBps <= 10000, "maxPositionBps > 100%");
        require(_dailyLossLimitBps <= 10000, "dailyLossLimitBps > 100%");
        require(_stopLossBps <= 10000, "stopLossBps > 100%");
        policy = Policy(
            _maxTradeBps,
            _maxPositionBps,
            _dailyLossLimitBps,
            _stopLossBps,
            _tradingEnabled
        );
        emit PolicyUpdated(
            _maxTradeBps,
            _maxPositionBps,
            _dailyLossLimitBps,
            _stopLossBps,
            _tradingEnabled
        );
    }

    /// @notice Called by the executor when a losing trade / stop-loss realizes a loss.
    /// @param lossAmount realized loss in tokenB (quote) units.
    function recordLoss(uint256 lossAmount) external onlyExecutor {
        _rollDay();
        realizedLossToday += lossAmount;
        emit LossRecorded(currentDay, lossAmount, realizedLossToday);
    }

    /// @notice Policy read for enforcement — restricted to the registered executor.
    function getPolicy() external view onlyExecutor returns (Policy memory) {
        return policy;
    }

    /// @notice Realized loss for the current day (rolls the day counter lazily).
    function lossToday() external view returns (uint256) {
        if (block.timestamp / 1 days != currentDay) return 0;
        return realizedLossToday;
    }

    function _rollDay() internal {
        uint256 today = block.timestamp / 1 days;
        if (today != currentDay) {
            currentDay = today;
            realizedLossToday = 0;
        }
    }
}
