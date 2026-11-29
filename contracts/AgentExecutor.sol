// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

interface IERC20X {
    function transfer(address to, uint256 amount) external returns (bool);
    function approve(address spender, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

interface IPolicyRegistry {
    struct Policy {
        uint256 maxTradeBps;
        uint256 maxPositionBps;
        uint256 dailyLossLimitBps;
        uint256 stopLossBps;
        bool tradingEnabled;
    }
    function getPolicy() external view returns (Policy memory);
    function lossToday() external view returns (uint256);
    function recordLoss(uint256 lossAmount) external;
}

interface ISimpleAMM {
    function swapAForB(uint256 amountIn) external returns (uint256 amountOut);
    function swapBForA(uint256 amountIn) external returns (uint256 amountOut);
    function getSpotPrice() external view returns (uint256);
    function tokenA() external view returns (address);
    function tokenB() external view returns (address);
}

/// @title AgentExecutor — holds the agent's funds and executes trades ONLY
///        through the on-chain policy gate.
/// @notice Every order is checked against the PolicyRegistry inside this
///         contract before any swap. A violating order emits PolicyViolation
///         and returns false WITHOUT moving funds (no revert, so the agent
///         can log and continue). tokenA = base asset (e.g. tHSK),
///         tokenB = quote asset (e.g. tUSD). Position is the open long
///         position in tokenA, valued in tokenB.
contract AgentExecutor {
    address public owner;
    IERC20X public tokenA;
    IERC20X public tokenB;
    IPolicyRegistry public registry;
    ISimpleAMM public amm;

    uint256 private _position;   // open position size, in tokenA
    uint256 private _costBasis;  // total tokenB spent acquiring the open position
    uint256 private _entryPrice; // volume-weighted entry price, tokenB per tokenA, scaled 1e18

    event TradeExecuted(string direction, uint256 amountIn, uint256 amountOut, uint256 price);
    event PolicyViolation(string reason);
    event StopLossTriggered(uint256 amountSold, uint256 amountOut, uint256 spotPrice);
    event RegistrySet(address indexed registry);
    event AmmSet(address indexed amm);
    event Withdrawn(address indexed token, address indexed to, uint256 amount);

    modifier onlyOwner() {
        require(msg.sender == owner, "not owner");
        _;
    }

    constructor(address _tokenA, address _tokenB) {
        require(_tokenA != address(0) && _tokenB != address(0), "zero token");
        owner = msg.sender;
        tokenA = IERC20X(_tokenA);
        tokenB = IERC20X(_tokenB);
    }

    function setRegistry(address _registry) external onlyOwner {
        require(_registry != address(0), "zero registry");
        registry = IPolicyRegistry(_registry);
        emit RegistrySet(_registry);
    }

    function setAMM(address _amm) external onlyOwner {
        require(_amm != address(0), "zero amm");
        amm = ISimpleAMM(_amm);
        emit AmmSet(_amm);
    }

    // ---------- views ----------

    function position() external view returns (uint256) {
        return _position;
    }

    function entryPrice() external view returns (uint256) {
        return _entryPrice;
    }

    function costBasis() external view returns (uint256) {
        return _costBasis;
    }

    function tokenABalance() external view returns (uint256) {
        return tokenA.balanceOf(address(this));
    }

    function tokenBBalance() external view returns (uint256) {
        return tokenB.balanceOf(address(this));
    }

    /// @notice Total account value denominated in tokenB (cash + position at spot).
    function totalValueB() public view returns (uint256) {
        uint256 cash = tokenB.balanceOf(address(this));
        if (_position == 0) return cash;
        uint256 spot = amm.getSpotPrice();
        return cash + ((_position * spot) / 1e18);
    }

    // ---------- trading ----------

    /// @notice Buy tokenA spending `amountIn` of tokenB, gated by the policy.
    function executeBuy(uint256 amountIn) external returns (bool) {
        if (amountIn == 0) return _violate("ZERO_AMOUNT");
        IPolicyRegistry.Policy memory p = registry.getPolicy();

        // (a) master switch
        if (!p.tradingEnabled) return _violate("TRADING_DISABLED");
        // (b) single-trade size vs relevant (quote) balance
        uint256 cashB = tokenB.balanceOf(address(this));
        if (amountIn * 10000 > p.maxTradeBps * cashB) return _violate("MAX_TRADE_SIZE");
        // (d) daily realized-loss limit
        uint256 total = totalValueB();
        if (registry.lossToday() * 10000 > p.dailyLossLimitBps * total) {
            return _violate("DAILY_LOSS_LIMIT");
        }
        // (c) position after the trade vs total value
        uint256 spot = amm.getSpotPrice();
        uint256 positionValueAfter = ((_position * spot) / 1e18) + amountIn;
        if (positionValueAfter * 10000 > p.maxPositionBps * total) {
            return _violate("MAX_POSITION");
        }

        require(tokenB.approve(address(amm), amountIn), "approve failed");
        uint256 amountOut = amm.swapBForA(amountIn);

        _costBasis += amountIn;
        _position += amountOut;
        _entryPrice = (_costBasis * 1e18) / _position;

        uint256 price = (amountIn * 1e18) / amountOut; // tokenB per tokenA, 1e18-scaled
        emit TradeExecuted("BUY", amountIn, amountOut, price);
        return true;
    }

    /// @notice Sell `amountIn` of tokenA for tokenB, gated by the policy.
    /// @dev The max-position check is intentionally not applied to sells:
    ///      reducing a position must never be blocked by the position cap.
    function executeSell(uint256 amountIn) external returns (bool) {
        if (amountIn == 0) return _violate("ZERO_AMOUNT");
        IPolicyRegistry.Policy memory p = registry.getPolicy();

        // (a) master switch
        if (!p.tradingEnabled) return _violate("TRADING_DISABLED");
        // (b) single-trade size vs relevant (base) balance
        uint256 balA = tokenA.balanceOf(address(this));
        if (amountIn * 10000 > p.maxTradeBps * balA) return _violate("MAX_TRADE_SIZE");
        // (d) daily realized-loss limit
        if (registry.lossToday() * 10000 > p.dailyLossLimitBps * totalValueB()) {
            return _violate("DAILY_LOSS_LIMIT");
        }
        if (amountIn > _position) return _violate("INSUFFICIENT_POSITION");

        require(tokenA.approve(address(amm), amountIn), "approve failed");
        uint256 amountOut = amm.swapAForB(amountIn);

        // Realize PnL proportionally against the cost basis.
        uint256 costPortion = (_costBasis * amountIn) / _position;
        _position -= amountIn;
        _costBasis -= costPortion;
        if (_position == 0) {
            _costBasis = 0;
            _entryPrice = 0;
        } else {
            _entryPrice = (_costBasis * 1e18) / _position;
        }
        if (amountOut < costPortion) {
            registry.recordLoss(costPortion - amountOut);
        }

        uint256 price = (amountOut * 1e18) / amountIn; // tokenB per tokenA, 1e18-scaled
        emit TradeExecuted("SELL", amountIn, amountOut, price);
        return true;
    }

    /// @notice If spot <= entry * (1 - stopLossBps/10000), dump the whole
    ///         position and record the realized loss. Bypasses the trade gate
    ///         by design — risk exit must always be possible.
    function checkStopLoss() external returns (bool) {
        if (_position == 0) return false;
        IPolicyRegistry.Policy memory p = registry.getPolicy();
        uint256 spot = amm.getSpotPrice();
        uint256 threshold = (_entryPrice * (10000 - p.stopLossBps)) / 10000;
        if (spot > threshold) return false;

        uint256 amount = _position;
        uint256 cost = _costBasis;
        require(tokenA.approve(address(amm), amount), "approve failed");
        uint256 amountOut = amm.swapAForB(amount);

        _position = 0;
        _costBasis = 0;
        _entryPrice = 0;
        if (amountOut < cost) {
            registry.recordLoss(cost - amountOut);
        }
        emit StopLossTriggered(amount, amountOut, spot);
        return true;
    }

    // ---------- owner ----------

    /// @notice Emergency withdrawal of either token to the owner.
    function withdraw(address token, uint256 amount) external onlyOwner {
        require(IERC20X(token).transfer(owner, amount), "withdraw failed");
        emit Withdrawn(token, owner, amount);
    }

    function _violate(string memory reason) internal returns (bool) {
        emit PolicyViolation(reason);
        return false;
    }
}
